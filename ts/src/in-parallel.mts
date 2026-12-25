// Runs a task for each item with at most `limit` running at once and returns the results in the items' order.
// The first failure is rethrown after the tasks already started have settled, and no further task starts.
// Once `signal` is aborted no further task starts either: the tasks already started settle, and each item not
// started gets `skip(item, index)` (or `undefined`) as its result, so the results always cover every item.
// See verification/tla/ParallelAbort.tla.
export interface InParallelOptions<T, R> {
  signal?: AbortSignal;
  skip?: (item: T, index: number) => R;
}

export async function inParallel<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number, lane: number) => Promise<R> | R,
  { signal, skip }: InParallelOptions<T, R> = {},
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async (_, lane) => {
    while (next < items.length && !failure) {
      const index = next++;
      // Read in the same synchronous step that would start the task, so an abort is never missed.
      if (signal?.aborted) {
        results[index] = skip?.(items[index], index) as R;
        continue;
      }
      try {
        results[index] = await task(items[index], index, lane);
      } catch (error) {
        failure ??= { error };
      }
    }
  });
  await Promise.all(lanes);
  if (failure) throw failure.error;
  return results;
}
