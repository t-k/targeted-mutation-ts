import type { NodeTestOutcome } from './node-test.mjs';
import { baselineHits, driftedSwitches, judgeRun, needsOwnProcess } from './node-persistent-policy.mjs';
import type { HitCounts, WorkerReply, WorkerRequest } from './node-persistent-protocol.mjs';

// Trials of `--runner node` in processes that stay alive. Each trial takes a process for itself: the files run with
// the edit switched on, and right after that once more without it. The answer counts only if this control run passed
// and hit every switch as often as the baseline did, and if no run left a changed global behind. Otherwise the process is dropped and the caller runs the trial
// in processes of its own. See verification/tla/NodePersistentSession.tla.

export interface PersistentLane {
  run(request: WorkerRequest, timeoutMs: number): Promise<WorkerReply | { broken: string }>;
  // A new process in the same copy of the project.
  recycle(): void;
  // Ends the process and removes its copy.
  close(): Promise<void>;
}

export interface PersistentSessionOptions {
  baseline: { tests?: unknown[] };
  observations: Parameters<typeof baselineHits>[0];
  openLane: () => PersistentLane;
  timeoutMs: number;
  maxTrials?: number;
  maxHeapBytes?: number;
}

export interface PersistentTrial {
  files: string[];
  active: string;
  shift?: number;
}

export type PersistentAnswer =
  | { declined: string }
  // `rest` are the files that cannot run in a shared process, and why. They have no part in the answer.
  | { status: 'killed' | 'survived'; run: NodeTestOutcome; rest: string[]; restReason?: string };

// What two runs of a file without an edit showed.
interface FileProfile {
  // Why the file cannot run in a shared process, if it cannot.
  problem?: string;
  detail?: string;
  durationMs: number;
  varying: Set<string>;
  sharesState: boolean;
  exitListeners: number;
}

export interface IsolatedFileReason {
  file: string;
  reason: string;
  detail?: string;
  count: number;
}

interface LaneState {
  lane: PersistentLane;
  trials: number;
  heapUsed: number;
  ran: Set<string>;
}

const MAX_TRIALS = 40;
const MAX_HEAP_BYTES = 512 * 1024 * 1024;
const MAX_STRIKES = 3;
const MAX_OPEN_FAILURES = 2;
const MIN_RUN_MS = 1_000;
// A trial that needs longer than this many normal runs goes to a process of its own, which has the full time limit.
const TIME_FACTOR = 5;

const unusable = (problem = 'cannot-run-again', detail?: string): FileProfile => ({
  problem,
  ...(detail ? { detail } : {}),
  durationMs: 0,
  varying: new Set(),
  sharesState: false,
  exitListeners: 0,
});

function extractProfileFailureDetail(reply: WorkerReply, judgedProblem: string | undefined, isFirst: boolean): string | undefined {
  for (const fileRun of reply.files) {
    if (fileRun.problems.length) return fileRun.problems[0];
    for (const event of fileRun.events) {
      if (event.type !== 'test:fail') continue;
      const text = [
        event.error?.code,
        event.error?.message,
        (event.error as { cause?: { code?: string; message?: string } } | undefined)?.cause?.code,
        (event.error as { cause?: { code?: string; message?: string } } | undefined)?.cause?.message,
      ].filter(Boolean).join(' ');
      if (/EADDRINUSE|address already in use/i.test(text)) return 'port-in-use';
    }
  }
  return judgedProblem ?? (isFirst ? 'failed-in-worker' : 'failed-on-rerun');
}

export function createPersistentSession({ baseline, observations, openLane, timeoutMs, maxTrials = MAX_TRIALS, maxHeapBytes = MAX_HEAP_BYTES }: PersistentSessionOptions) {
  const expectedHits = baselineHits(observations);
  const ownProcess = needsOwnProcess(observations);
  const ownProcessDetail = new Map<string, string>();
  for (const rec of observations) {
    if (!rec.file) continue;
    if (rec.foreignContext) ownProcessDetail.set(rec.file, 'vm-context');
    else if (rec.childSpawned || rec.untrackedChildSpawned) ownProcessDetail.set(rec.file, 'child-process');
  }
  const profiles = new Map<string, Promise<FileProfile>>();
  const unfit = new Map<string, string>();
  const unfitDetail = new Map<string, string>();
  const strikes = new Map<string, number>();
  const declined: Record<string, number> = {};
  const isolatedReasonCounts = new Map<string, IsolatedFileReason>();
  const lanes = new Set<LaneState>();
  const idle: LaneState[] = [];
  let workers = 0;
  let inWorker = 0;
  let openFailures = 0;
  let closed = false;

  const recordIsolatedFile = (file: string, reason: string, detail?: string): void => {
    const key = `${file}\0${reason}\0${detail ?? ''}`;
    const existing = isolatedReasonCounts.get(key);
    if (existing) existing.count++;
    else isolatedReasonCounts.set(key, { file, reason, ...(detail ? { detail } : {}), count: 1 });
  };

  const recordIsolatedFiles = (files: string[], reason: string, detailFor?: (file: string) => string | undefined): void => {
    for (const file of files) {
      if (!file) continue;
      recordIsolatedFile(file, reason, detailFor?.(file));
    }
  };

  const isStruck = (file: string): boolean => (strikes.get(file) ?? 0) >= MAX_STRIKES;
  const strike = (files: string[]): void => files.forEach(file => strikes.set(file, (strikes.get(file) ?? 0) + 1));

  function acquire(): LaneState | undefined {
    const waiting = idle.pop();
    if (waiting) return waiting;
    if (openFailures >= MAX_OPEN_FAILURES) return undefined;
    try {
      const state = { lane: openLane(), trials: 0, heapUsed: 0, ran: new Set<string>() };
      lanes.add(state);
      workers = Math.max(workers, lanes.size);
      return state;
    } catch {
      openFailures++;
      return undefined;
    }
  }

  function recycle(state: LaneState): void {
    state.lane.recycle();
    Object.assign(state, { trials: 0, heapUsed: 0, ran: new Set<string>() });
  }

  async function drop(state: LaneState): Promise<void> {
    if (lanes.delete(state)) await state.lane.close();
  }

  // Only a lane whose last run was a clean one comes back.
  function release(state: LaneState): void {
    if (closed || !lanes.has(state)) return;
    if (state.trials >= maxTrials || state.heapUsed > maxHeapBytes) recycle(state);
    idle.push(state);
  }

  async function run(state: LaneState, request: WorkerRequest, limitMs: number): Promise<WorkerReply | { broken: string }> {
    const reply = await state.lane.run(request, limitMs);
    if ('broken' in reply) return reply;
    for (const { file } of reply.files) state.ran.add(file);
    state.heapUsed = reply.heapUsed;
    return reply;
  }

  // A file is usable if it passes twice in one process and leaves the globals as they were. Switches that it hits another number of times than the
  // baseline cannot be checked by a control run.
  async function profile(state: LaneState, file: string): Promise<FileProfile> {
    const varying = new Set<string>();
    let durationMs = 0;
    let sharesState = false;
    let exitListeners = 0;
    for (const isFirst of [true, false]) {
      const reply = await run(state, { files: [file] }, timeoutMs);
      if ('broken' in reply) return unusable('cannot-run-again', reply.broken);
      const judged = judgeRun(reply, [file], baseline, () => (isFirst ? Number.POSITIVE_INFINITY : 0));
      if (judged.status !== 'survived') {
        return unusable('cannot-run-again', extractProfileFailureDetail(reply, judged.problem, isFirst));
      }
      const [result] = reply.files;
      if (result.changesGlobals) return unusable('changes-globals');
      if (isFirst) exitListeners = result.exitListeners;
      durationMs = Math.max(durationMs, result.durationMs);
      sharesState ||= result.sharesState;
      for (const id of driftedSwitches(result.hits, expectedHits.get(file))) varying.add(id);
    }
    return { durationMs, varying, sharesState, exitListeners };
  }

  function profileOf(state: LaneState, file: string): Promise<FileProfile> {
    const known = profile(state, file).catch(() => unusable()).then(found => {
      if (found.problem) {
        unfit.set(file, found.problem);
        if (found.detail) unfitDetail.set(file, found.detail);
      }
      return found;
    });
    profiles.set(file, known);
    return known;
  }

  // The files of a trial that can share a process, with their profiles. A failed check may have changed the process.
  async function selectUsable(state: LaneState, files: string[]): Promise<{ usable: Map<string, FileProfile>; state?: LaneState }> {
    let current: LaneState | undefined = state;
    // Files that no other trial is checking come first, so that trials which start together share the checks.
    for (const file of files) {
      if (profiles.has(file)) continue;
      current ??= acquire();
      if (!current || closed) break;
      if (!(await profileOf(current, file)).problem) continue;
      await drop(current);
      current = undefined;
    }
    const usable = new Map<string, FileProfile>();
    for (const file of files) {
      const known = await profiles.get(file);
      if (known && !known.problem) usable.set(file, known);
    }
    if (closed) return { usable };
    return { usable, state: current ?? (usable.size ? acquire() : undefined) };
  }

  // `blamed` are the files whose control run failed. Any other problem is the edit's own doing, such as an endless loop.
  type Attempt = { answer: Extract<PersistentAnswer, { status: unknown }>; activations: number } | { problem: string; blamed?: string[] } | 'unconfirmed';

  // One trial and its control run.
  async function attempt(state: LaneState, { active, shift }: PersistentTrial, usable: Map<string, FileProfile>): Promise<Attempt> {
    const files = [...usable.keys()];
    const durationMs = files.reduce((sum, file) => sum + usable.get(file)!.durationMs, 0);
    const limitMs = Math.min(timeoutMs, Math.max(MIN_RUN_MS, durationMs * TIME_FACTOR));
    const allowed = new Map(files.map(file => [file, state.ran.has(file) ? 0 : usable.get(file)!.exitListeners]));
    const allowedExitListeners = (file: string) => allowed.get(file) ?? 0;
    const wasFirstRun = state.ran.size === 0;
    const expected = files.reduce((sum, file) => sum + (expectedHits.get(file)?.[active] ?? 0), 0);

    state.trials++;
    const trial = await run(state, { files, active, ...(shift ? { shift } : {}), hitLimit: Math.max(1_000, expected * 100) }, limitMs);
    if ('broken' in trial) return { problem: trial.broken };
    const judged = judgeRun(trial, files, baseline, allowedExitListeners);
    if (!judged.status) return { problem: judged.problem! };
    // The change can hide the edit from the files after this one, and make them fail as well.
    if (trial.files.some(file => file.changesGlobals)) return { problem: 'changes-globals' };

    // A module that the runs of a process share can keep what an earlier run stored, and hide the edit.
    if (judged.status === 'survived' && !wasFirstRun && [...usable.values()].some(({ sharesState }) => sharesState)) return 'unconfirmed';

    const started = trial.files.map(({ file }) => file);
    const control = await run(state, { files: started }, timeoutMs);
    if ('broken' in control) return { problem: 'control-failed', blamed: started };
    const isClean = judgeRun(control, started, baseline).status === 'survived' &&
      control.files.every(({ file, hits, changesGlobals }) => !changesGlobals && hitsAsExpected(hits, file, usable.get(file)!));
    if (!isClean) return { problem: 'control-failed', blamed: control.files.slice(-1).map(({ file }) => file) };
    return { answer: { status: judged.status, run: judged.run!, rest: [] }, activations: trial.activations };
  }

  const hitsAsExpected = (hits: HitCounts, file: string, { varying }: FileProfile): boolean =>
    driftedSwitches(hits, expectedHits.get(file)).every(id => varying.has(id));

  const whyLeft = (files: string[]): string =>
    files.some(file => ownProcess.has(file)) ? 'own-process'
      : files.some(isStruck) ? 'too-many-failures'
        : files.map(file => unfit.get(file)).find(Boolean) ?? 'worker-unavailable';

  const recordRemainingReasons = (files: string[]): void => {
    for (const file of files) {
      if (ownProcess.has(file)) recordIsolatedFile(file, 'own-process', ownProcessDetail.get(file));
      else if (isStruck(file)) recordIsolatedFile(file, 'too-many-failures');
      else if (unfit.has(file)) recordIsolatedFile(file, unfit.get(file)!, unfitDetail.get(file));
    }
  };

  async function decide(request: PersistentTrial): Promise<PersistentAnswer> {
    if (closed) return { declined: 'closed' };
    const candidates = request.files.filter(file => !ownProcess.has(file));
    if (!candidates.length) {
      recordIsolatedFiles(request.files, 'own-process', file => ownProcessDetail.get(file));
      return { declined: 'own-process' };
    }
    const files = candidates.filter(file => !isStruck(file));
    if (!files.length) {
      recordIsolatedFiles(candidates, 'too-many-failures');
      return { declined: 'too-many-failures' };
    }
    const first = acquire();
    if (!first) return { declined: 'worker-unavailable' };

    const { usable, state } = await selectUsable(first, files);
    if (!state) {
      if (!closed && !usable.size) recordRemainingReasons(files);
      return { declined: closed ? 'closed' : usable.size ? 'worker-unavailable' : whyLeft(files) };
    }
    try {
      if (!usable.size) {
        recordRemainingReasons(files);
        return { declined: whyLeft(files) };
      }
      const varyingFiles = [...usable.entries()].filter(([, p]) => p.varying.has(request.active)).map(([f]) => f);
      if (varyingFiles.length) {
        recordIsolatedFiles(varyingFiles, 'hits-vary');
        return { declined: 'hits-vary' };
      }

      let result = await attempt(state, request, usable);
      if (result === 'unconfirmed' && !closed) {
        recycle(state);
        result = await attempt(state, request, usable);
      }
      if (result === 'unconfirmed') return { declined: 'closed' };
      if ('problem' in result) {
        await drop(state);
        if (closed) return { declined: 'closed' };
        strike(result.blamed ?? []);
        recordIsolatedFiles(result.blamed?.length ? result.blamed : [...usable.keys()], result.problem);
        return { declined: result.problem };
      }
      for (const file of usable.keys()) strikes.delete(file);
      if (!result.activations) return { declined: 'edit-not-reached' };
      const rest = request.files.filter(file => !usable.has(file));
      if (rest.length && result.answer.status !== 'killed') recordRemainingReasons(rest);
      return { ...result.answer, rest, ...(rest.length ? { restReason: whyLeft(rest) } : {}) };
    } finally {
      release(state);
    }
  }

  return {
    async trial(request: PersistentTrial): Promise<PersistentAnswer> {
      const answer = await decide(request);
      if ('declined' in answer) declined[answer.declined] = (declined[answer.declined] ?? 0) + 1;
      else inWorker++;
      return answer;
    },
    stats: () => {
      const isolatedReasons = [...isolatedReasonCounts.values()]
        .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file) || a.reason.localeCompare(b.reason))
        .slice(0, 5);
      return {
        workers,
        inWorker,
        declined: { ...declined },
        ...(isolatedReasons.length ? { isolatedReasons } : {}),
      };
    },
    async close(): Promise<void> {
      closed = true;
      idle.length = 0;
      await Promise.all([...lanes].map(drop));
    },
  };
}

export type PersistentSession = ReturnType<typeof createPersistentSession>;
