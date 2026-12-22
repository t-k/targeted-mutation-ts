import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';

interface TraceTaskState {
  marker: string | undefined;
  closed: boolean;
}

export interface TraceWriterOptions {
  producer?: string;
  immediate?: boolean;
}

export interface TraceWriter {
  write: (row: unknown, task?: object | null) => void;
}

// One line of the trace: a recorded comparison, a hit, the loaded sites, or a buffer marker.
export interface TraceRecord {
  hit?: unknown;
  traceWriter?: string;
  traceBuffer?: string;
  [key: string]: unknown;
}

const chunkSize = 64 * 1024;
const workerWriters = new Map<string, TraceWriter>();

export function pendingTraceDirectory(trace: string): string {
  return trace + '.pending';
}

export function createTraceWriter(
  trace: string,
  onFinished: (task: object, finish: () => void) => void,
  { producer, immediate }: TraceWriterOptions = {},
): TraceWriter {
  const tasks = new WeakMap<object, TraceTaskState>();
  const pending = pendingTraceDirectory(trace);
  const writerHeader = producer ? JSON.stringify({ traceWriter: producer }) + '\n' : '';
  let active: object | null | undefined;
  let lines: string[] = [];
  let bytes = 0;

  function publish(data: string): void {
    appendFileSync(trace, writerHeader + data);
  }

  function flush(): void {
    if (!lines.length) return;
    publish(lines.join('') + (producer ? '{"traceBuffer":"closed"}\n' : ''));
    lines = [];
    bytes = 0;
  }

  function begin(task: object, state: TraceTaskState): void {
    try {
      onFinished(task, () => {
        flush();
        if (state.marker) rmdirSync(state.marker);
        state.closed = true;
      });
    } catch {
      state.closed = true;
    }
    if (!state.closed) state.marker = mkdtempSync(join(pending, 'task-'));
  }

  return { write(row: unknown, task?: object | null) {
    const line = JSON.stringify(row) + '\n';
    if (immediate) {
      publish(line);
      return;
    }
    if (task !== active || !task) flush();
    active = task;
    if (!task) {
      publish(line);
      return;
    }
    const state = tasks.get(task);
    if (!state) {
      // Most tests see very few comparisons. Write the first event without registering a hook.
      tasks.set(task, { marker: undefined, closed: false });
      publish(line);
      return;
    }
    if (!state.closed && !state.marker) begin(task, state);
    if (state.closed) {
      publish(line);
      return;
    }
    if (producer && !lines.length) publish('{"traceBuffer":"open"}\n');
    lines.push(line);
    bytes += Buffer.byteLength(line);
    if (bytes >= chunkSize) flush();
  } };
}

export function workerTraceWriter(
  trace: string,
  onFinished: (task: object, finish: () => void) => void,
  immediate?: boolean,
): TraceWriter {
  let writer = workerWriters.get(trace);
  if (!writer) {
    writer = createTraceWriter(trace, onFinished, { producer: randomUUID(), immediate });
    workerWriters.set(trace, writer);
  }
  return writer;
}

export function inspectTrace(trace: string): { rows: TraceRecord[] | null; overlap: boolean } {
  try {
    if (readdirSync(pendingTraceDirectory(trace)).length) return { rows: null, overlap: false };
    const outstanding = new Set<string | undefined>();
    const rows: TraceRecord[] = [];
    let writer: string | undefined;
    let overlap = false;
    for (const line of readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean)) {
      const row = JSON.parse(line) as TraceRecord;
      if (row?.traceWriter) {
        writer = row.traceWriter;
        // A foreign append during an open chunk may have passed an earlier observation.
        overlap ||= outstanding.size > 0 && !outstanding.has(writer);
      } else if (row?.traceBuffer === 'open') {
        outstanding.add(writer);
      } else if (row?.traceBuffer === 'closed') {
        outstanding.delete(writer);
      } else {
        rows.push(row);
      }
    }
    return { rows: overlap || outstanding.size ? null : rows, overlap };
  } catch {
    return { rows: null, overlap: false };
  }
}

export function readCompletedTrace(trace: string): TraceRecord[] | null {
  return inspectTrace(trace).rows;
}

export function sameObservations(reference: ReadonlyArray<TraceRecord | null> | null | undefined, replay: ReadonlyArray<TraceRecord | null> | null | undefined): boolean {
  if (!reference || !replay) return reference === replay;
  let index = 0;
  for (const row of reference) {
    if (row?.hit !== undefined) continue;
    while (index < replay.length && replay[index]?.hit !== undefined) index++;
    if (index === replay.length || JSON.stringify(row) !== JSON.stringify(replay[index])) return false;
    index++;
  }
  while (index < replay.length && replay[index]?.hit !== undefined) index++;
  return index === replay.length;
}
