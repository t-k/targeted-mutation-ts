import { afterEach, beforeAll, beforeEach, inject } from 'vitest';

const session = (inject as (key: string) => any)('tmtSession');
// The in-thread engine replaces the injected state for each control and trial it starts.
const globals = globalThis as Record<PropertyKey, any>;
const state = globals[Symbol.for('targeted-mutation-ts/trial')] ?? session;
globals[Symbol.for('targeted-mutation-ts/session')] = session;
const { active, hitLimit, phase, staticActivation, shift } = state;
const namespace = globals.__stryker__ ??= {};
namespace.activeMutant = staticActivation ? active : undefined;
namespace.hitCount = 0;
namespace.hitLimit = hitLimit;
namespace.shift = shift ?? 0;

// The baseline needs to know which test reaches which switch. A trial notes the same, so that what a surviving
// edit changes in the code a test runs can be told per test. A control run counts all its hits together.
if (phase === 'baseline' || phase === 'trial') {
  beforeEach(({ task }) => { namespace.currentTestId = task.id; });
  afterEach(() => { namespace.currentTestId = undefined; });
}
if (phase === 'trial' && !staticActivation) beforeAll(() => { namespace.activeMutant = active; });
