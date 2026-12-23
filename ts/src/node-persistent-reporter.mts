import type { NodeTestEventData } from './node-test-events.mjs';

// Loaded twice in one process under the same URL: `node:test` hands its events over, and the worker listens.
type Listener = (type: string, data: NodeTestEventData) => void;
let listener: Listener | undefined;

export function onTestEvent(next: Listener): void {
  listener = next;
}

export default async function* report(source: AsyncIterable<{ type: string; data: unknown }>): AsyncGenerator<string> {
  for await (const { type, data } of source) {
    listener?.(type, data as NodeTestEventData);
    yield '';
  }
}
