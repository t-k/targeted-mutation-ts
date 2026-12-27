import { readFileSync } from 'node:fs';
import { isRecordedValue } from './value-threshold.mjs';
export { writeAtomicJson } from './comparison-handoff-io.mjs';

export type VitestRecordingRoute = 'separate' | 'session';

export function resolveVitestRecordingRoute(env: NodeJS.ProcessEnv = process.env): VitestRecordingRoute {
  return env.TMT_VITEST_RECORDING === 'separate' ? 'separate' : 'session';
}

const reasons = ['foreign-realm', 'values-capped', 'payload-failed', 'session-ended'] as const;
export type RecordingUnavailableReason = typeof reasons[number];
export type RecordingOutcome =
  | { version: 1; status: 'recorded'; tests: unknown[]; files: string[]; runtimeComparisonKeys?: string[]; runtimeSwitchFiles?: string[]; sampledPriorCount?: number; sampledPriorKeys?: string[] }
  | { version: 1; status: 'unavailable'; reason: RecordingUnavailableReason; detail?: string };

export type ExtrasReply =
  | { version: 1; status: 'ready'; extras: unknown[] }
  | { version: 1; status: 'failed'; reason: string };

function object(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function envelope(raw: unknown): raw is Record<string, unknown> {
  return object(raw) && Object.hasOwn(raw, 'version') && raw.version === 1;
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

const testStatuses = new Set<unknown>(['passed', 'failed', 'skipped', 'skip', 'todo', 'pending']);

function testIdentity(test: unknown): boolean {
  return object(test) && typeof test.id === 'string' && !!test.id && typeof test.file === 'string'
    && typeof test.name === 'string' && (test.project === undefined || typeof test.project === 'string')
    && testStatuses.has(test.status);
}

function validRecordedValue(value: unknown): boolean {
  if (!isRecordedValue(value)) return false;
  if (value[0] !== 'bigint') return true;
  if (!/^-?\d+$/.test(value[1])) return false;
  try {
    BigInt(value[1]);
    return true;
  } catch {
    return false;
  }
}

function extra(edit: unknown): boolean {
  if (!object(edit) || typeof edit.file !== 'string' || !edit.file || !Number.isSafeInteger(edit.at) || Number(edit.at) < 0) return false;
  if (edit.line !== undefined && (!Number.isSafeInteger(edit.line) || Number(edit.line) < 1)) return false;
  return object(edit.shift) ? validRecordedValue(edit.shift.to) : Number.isSafeInteger(edit.shift) && edit.shift !== 0;
}

function integerRow(row: unknown): boolean {
  return Array.isArray(row) && row.length === 3 && Number.isSafeInteger(row[0]) && Number.isSafeInteger(row[1]) && typeof row[2] === 'boolean';
}

function comparisonSlot(slot: unknown): boolean {
  if (!object(slot) || !Array.isArray(slot.rows) || !slot.rows.every(integerRow)
    || typeof slot.invalid !== 'boolean' || typeof slot.overflow !== 'boolean') return false;
  if (slot.extrema !== undefined && (!object(slot.extrema) || !Object.values(slot.extrema).every(integerRow))) return false;
  if (slot.opaque !== undefined && typeof slot.opaque !== 'boolean') return false;
  if (slot.negativeZero !== undefined && typeof slot.negativeZero !== 'boolean') return false;
  return slot.values === undefined || (Array.isArray(slot.values) && slot.values.every(row =>
    Array.isArray(row) && row.length === 3 && validRecordedValue(row[0]) && validRecordedValue(row[1]) && typeof row[2] === 'boolean'));
}

export function isComparisonRecord(row: unknown): boolean {
  return object(row) && strings(row.loadedComparisons) && strings(row.loadedFiles) && object(row.comparisons)
    && Object.entries(row.comparisons).every(([key, tests]) => /.:\d+$/.test(key) && object(tests) && Object.values(tests).every(comparisonSlot));
}

export function parseRecordingOutcome(raw: unknown): RecordingOutcome | null {
  if (!envelope(raw)) return null;
  if (raw.status === 'unavailable' && reasons.some(reason => reason === raw.reason)
    && (raw.detail === undefined || typeof raw.detail === 'string')) return raw as RecordingOutcome;
  if (raw.status !== 'recorded' || !Array.isArray(raw.tests) || !raw.tests.every(testIdentity) || !strings(raw.files)) return null;
  for (const field of ['runtimeComparisonKeys', 'runtimeSwitchFiles', 'sampledPriorKeys']) {
    if (raw[field] !== undefined && !strings(raw[field])) return null;
  }
  const count = raw.sampledPriorCount;
  if (count !== undefined && (!Number.isSafeInteger(count) || (count as number) < 0)) return null;
  return raw as RecordingOutcome;
}

export function parseExtrasReply(raw: unknown): ExtrasReply {
  if (envelope(raw)) {
    if (raw.status === 'ready' && Array.isArray(raw.extras) && raw.extras.every(extra)) return raw as ExtrasReply;
    if (raw.status === 'failed' && typeof raw.reason === 'string') return raw as ExtrasReply;
  }
  return { version: 1, status: 'failed', reason: 'malformed-extras-reply' };
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function readRecordingOutcomeFile(filePath: string): RecordingOutcome | null {
  return parseRecordingOutcome(readJson(filePath));
}

export function readExtrasReplyFile(filePath: string): ExtrasReply | null {
  const raw = readJson(filePath);
  return raw === undefined ? null : parseExtrasReply(raw);
}
