import { performance } from 'node:perf_hooks';

// When a Worker writes its observations before a message leaves it (review 2026-12-06 A10).
//
// A full write serializes everything recorded so far, which grows with the code the Worker covers. Writing before
// every message would make a Worker that sends many messages pay that cost each time, so a message sent sooner
// after the last write than `ratio` times what that write took leaves without one: a small marker is written
// first (`markPending`), and one full write is made once the Worker's turn is over (`defer`), which removes the
// marker (`clearPending`). A Worker terminated in between leaves the marker, and the runner then takes its coverage
// as incomplete. If the marker cannot be written, the full write is made before the message as usual.
// The time spent writing stays within about 1/(ratio + 1) of the time the Worker runs.
export interface ObservationFlusherOptions {
  write: () => boolean | void;
  markPending: () => boolean;
  clearPending: () => void;
  now?: () => number;
  defer?: (fn: () => void) => unknown;
  ratio?: number;
}

export function createObservationFlusher({
  write,
  markPending,
  clearPending,
  now = () => performance.now(),
  defer = (fn: () => void) => setImmediate(fn),
  ratio = 9,
}: ObservationFlusherOptions) {
  let cost = 0;
  let lastEnd = -Infinity;
  let pending = false;
  let deferred = false;
  const markDirty = () => {
    if (!pending) pending = markPending();
    return pending;
  };
  const flush = () => {
    const start = now();
    if (write() === false) {
      markDirty();
      return;
    }
    const end = now();
    cost = end - start;
    lastEnd = end;
    if (pending) {
      pending = false;
      clearPending();
    }
  };
  const beforeSend = () => {
    if (now() - lastEnd >= cost * ratio) {
      flush();
      return;
    }
    if (!markDirty()) {
      flush();
      return;
    }
    if (!deferred) {
      deferred = true;
      defer(() => {
        deferred = false;
        if (pending) flush();
      });
    }
  };
  return { flush, beforeSend, markDirty };
}
