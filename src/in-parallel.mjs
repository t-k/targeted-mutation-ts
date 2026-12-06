// Runs a task for each item with at most `limit` running at once and returns the results in the items' order.
// The first failure is rethrown after the tasks already started have settled, and no further task starts.
// Once `signal` is aborted no further task starts either: the tasks already started settle, and each item not
// started gets `skip(item, index)` (or `undefined`) as its result, so the results always cover every item.
// See verification/tla/ParallelAbort.tla.
export async function inParallel(items, limit, task, { signal, skip } = {}) {
  const results = new Array(items.length);
  let next = 0;
  let failure;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length && !failure) {
      const index = next++;
      // Read in the same synchronous step that would start the task, so an abort is never missed.
      if (signal?.aborted) {
        results[index] = skip?.(items[index], index);
        continue;
      }
      try {
        results[index] = await task(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  });
  await Promise.all(lanes);
  if (failure) throw failure.error;
  return results;
}
