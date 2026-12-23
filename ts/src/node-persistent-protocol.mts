import type { NodeTestEvent } from './node-test.mjs';

// What the session of `--runner node` and its workers say to each other. The worker loads this module beside the
// tests, so it imports no code.

export type HitCounts = Record<string, number>;

export interface WorkerRequest {
  files: string[];
  // The switch to turn on, how far it moves a comparison, and how often it may be hit. Absent in a run without an edit.
  active?: string;
  shift?: number;
  hitLimit?: number;
}

export interface WorkerFileRun {
  file: string;
  events: NodeTestEvent[];
  failed: boolean;
  durationMs: number;
  // Why the run says nothing about how the file behaves in a process of its own.
  problems: string[];
  // `exit` and `beforeExit` listeners that the run added: they would only run at the end of the worker.
  exitListeners: number;
  // The run used a module that later runs share.
  sharesState: boolean;
  // The run left a global or a built-in object other than it was, which every later run would see.
  changesGlobals: boolean;
  hits: HitCounts;
}

export interface WorkerReply {
  files: WorkerFileRun[];
  // How often the switch gave the edited code.
  activations: number;
  heapUsed: number;
}

export function addHits(total: HitCounts, counts: Record<string, unknown> | undefined): HitCounts {
  for (const [id, count] of Object.entries(counts ?? {})) total[id] = (total[id] ?? 0) + Number(count);
  return total;
}

// Whether more is open than before the run. A process of its own would still wait for that.
export function exceedsIdle(open: string[], idle: string[]): boolean {
  const left = [...idle];
  return open.some(resource => {
    const index = left.indexOf(resource);
    if (index < 0) return true;
    left.splice(index, 1);
    return false;
  });
}
