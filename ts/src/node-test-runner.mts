import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { run } from 'node:test';
import { canonicalPath, environmentError, lateTestError, isTestEvent, normalizeFile, runtimeFailureTypes, serializeTestEvent, timeoutRecorder, type RunnerEventEntry } from './node-test-events.mjs';

const manifestPath = process.argv[2];
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const workspace = canonicalPath(manifest.workspace);
const files = Array.isArray(manifest.files) ? manifest.files : [];
const reportPath = manifest.report;
const recordTimeoutEvidence = timeoutRecorder(reportPath);
const timeout = typeof manifest.timeout === 'number' && manifest.timeout > 0 ? manifest.timeout : undefined;
const execArgv = Array.isArray(manifest.execArgv) && manifest.execArgv.length ? manifest.execArgv : undefined;

// One run per file, in the given order, until a file fails: a trial needs one failure, not all of them.
const bail = manifest.bail === true && files.length > 0;

const events: Array<RunnerEventEntry | Record<string, unknown>> = [];
const stderrByFile = new Map<string, string>();
const environmentFiles = new Set<string>();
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
    if (type === 'test:diagnostic' && lateTestError.test(data.message)) {
      recordTimeoutEvidence();
      events.push({ type, file: normalizeFile(workspace, data.file), message: data.message });
      continue;
    }
    if (type === 'test:stderr') {
      const file = normalizeFile(workspace, data.file) ?? '';
      const current = stderrByFile.get(file) ?? '';
      const text = current + String(data.message ?? '');
      if (environmentError.test(text)) environmentFiles.add(file);
      const half = MAX_STDERR_PER_FILE / 2;
      stderrByFile.set(file, text.length <= MAX_STDERR_PER_FILE ? text : text.slice(0, half) + '\n' + text.slice(-half));
      continue;
    }
    if (type === 'test:summary') {
      if (!data.file) {
        ownSummary = { success: Boolean(data.success), counts: { ...data.counts } };
      } else {
        recordTimeoutEvidence.resetFile();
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
    if (!isTestEvent(type)) continue;
    const entry = serializeTestEvent(workspace, type, data);
    // Node 22 and 24 count a file whose suite failed in an `after` hook as successful.
    if (type === 'test:fail' && entry.todo === undefined && runtimeFailureTypes.has(entry.error?.failureType ?? '')) runtimeFailure = true;
    if (type === 'test:fail') recordTimeoutEvidence(entry);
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
const payload = { workspace, events, summary, ...(environmentFiles.size ? { environmentFiles: [...environmentFiles] } : {}), ...(notRun.length ? { notRun } : {}), ...(Object.keys(fileStderr).length ? { fileStderr } : {}), ...(fatalError ? { error: fatalError } : {}) };
writeFileSync(reportPath + '.part', JSON.stringify(payload), 'utf8');
renameSync(reportPath + '.part', reportPath);
process.exitCode = !fatalError && summary?.success === true ? 0 : 1;
