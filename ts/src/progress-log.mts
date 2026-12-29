import { closeSync, openSync, readSync } from 'node:fs';

// Session logs are append-only. Keep bytes until LF, including a UTF-8 character split across two writes.
export function followJsonl<T>(path: string) {
  let offset = 0;
  let pendingBytes = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const tail: Buffer[] = [];
  let failure: { error: unknown } | undefined;
  function throwIfFailed(): void {
    if (failure) throw failure.error;
  }
  function readInto(events: T[]): void {
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    try {
      for (;;) {
        // Only complete records advance offset. The buffered suffix has already been read.
        const bytes = readSync(fd, buffer, 0, buffer.length, offset + pendingBytes);
        if (!bytes) return;
        const chunk = buffer.subarray(0, bytes);
        let start = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          const part = chunk.subarray(start, end);
          const line = tail.length ? Buffer.concat([...tail, part]) : part;
          if (line.length) events.push(JSON.parse(line.toString('utf8')));
          offset += line.length + 1;
          tail.length = 0;
          pendingBytes = 0;
          start = end + 1;
        }
        if (start < bytes) {
          tail.push(Buffer.from(chunk.subarray(start)));
          pendingBytes += bytes - start;
        }
      }
    } finally {
      closeSync(fd);
    }
  }
  function read(): T[] {
    throwIfFailed();
    const events: T[] = [];
    try {
      readInto(events);
    } catch (error) {
      // Deliver the valid prefix once so it can be checkpointed before surfacing the failure.
      failure = { error };
      if (!events.length) throw error;
    }
    return events;
  }
  return Object.assign(read, { throwIfFailed });
}

interface ProgressEvent {
  baseline?: unknown;
  plan?: unknown;
  observed?: Record<string, unknown>;
  trialsStartedAt?: number;
  progress?: { completed?: number; stage?: string; reason?: string; trialTimeoutSeconds?: number };
  id?: string;
  retract?: string;
  extra?: unknown;
  durationMs?: number;
  status?: string;
  complete?: boolean;
  controlFallback?: unknown;
}

// Retain the original stream for the final report, but visit each event only once while polling.
export class SessionProgress<T extends ProgressEvent> {
  private readonly read: ReturnType<typeof followJsonl<T>>;
  private readonly retained = new Set<T>();
  private readonly answers = new Map<string, T[]>();
  private readonly timed: T[] = [];

  get events(): T[] {
    return [...this.retained];
  }

  baselineEvent?: T;
  planEvent?: T;
  observed?: Record<string, unknown>;
  startedAt?: number;
  lastTrial?: T;
  stage?: ProgressEvent['progress'];
  recorded = 0;
  completed = 0;
  complete = false;
  controlFallback = false;

  constructor(path: string) {
    this.read = followJsonl<T>(path);
  }

  throwIfFailed(): void {
    this.read.throwIfFailed();
  }

  poll(): T[] {
    const delta = this.read();
    for (const event of delta) {
      if (event.retract !== undefined) {
        // The newest answer for an id is removed first. Each timed row is popped at most once.
        const stack = this.answers.get(event.retract);
        if (!stack) continue;
        this.retained.delete(stack.pop()!);
        this.recorded--;
        if (!stack.length) this.answers.delete(event.retract);
        while (this.timed.length && !this.retained.has(this.timed.at(-1)!)) this.timed.pop();
        this.lastTrial = this.timed.at(-1);
        continue;
      }
      this.retained.add(event);
      if (event.baseline !== undefined) this.baselineEvent ??= event;
      if (event.plan) this.planEvent ??= event;
      this.observed ??= event.observed;
      this.startedAt ??= event.trialsStartedAt;
      const key = event.id ?? (event.extra !== undefined ? `extra:${event.extra}` : undefined);
      if (key !== undefined) {
        let stack = this.answers.get(key);
        if (!stack) this.answers.set(key, stack = []);
        stack.push(event);
        this.recorded++;
      }
      if (event.durationMs !== undefined && event.status !== undefined) {
        this.timed.push(event);
        this.lastTrial = event;
      }
      if (event.controlFallback) this.controlFallback = true;
      if (event.complete) this.complete = true;
      if (event.progress?.stage !== undefined) {
        this.stage = { ...event.progress, reason: event.progress.reason ?? this.stage?.reason };
      }
      this.completed = Math.max(this.completed, event.progress?.completed ?? 0);
    }
    return delta;
  }
}
