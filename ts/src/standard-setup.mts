import { afterEach, beforeAll, beforeEach, inject } from 'vitest';
import type { ReturnRecords } from './return-effects.mjs';
import type { CapturePolicy, CaptureScope } from './trial-control.mjs';
import type { ThresholdShift } from './value-threshold.mjs';

interface TrialState {
  capture?: CapturePolicy;
  active?: string;
  hitLimit?: number;
  phase?: string;
  staticActivation?: boolean;
  shift?: ThresholdShift;
}

interface SwitchNamespace {
  captureCoverage?: CaptureScope;
  captureReturns?: CaptureScope;
  activeMutant?: string;
  currentTestId?: string;
  hitCount?: number;
  hitLimit?: number;
  shift?: ThresholdShift;
  returned?: ReturnRecords;
  returnedRows?: boolean;
}

interface SessionGlobals {
  __stryker__?: SwitchNamespace;
  [key: symbol]: unknown;
}

const session = (inject as (key: string) => unknown)('tmtSession') as TrialState;
// The in-thread engine replaces the injected state for each control and trial it starts.
const globals = globalThis as SessionGlobals;
const state = (globals[Symbol.for('targeted-mutation-ts/trial')] as TrialState | undefined) ?? session;
globals[Symbol.for('targeted-mutation-ts/session')] = session;
const { active, hitLimit, phase, staticActivation, shift } = state;
const namespace = globals.__stryker__ ??= {};
namespace.captureCoverage = state.capture?.coverage;
namespace.captureReturns = state.capture?.returns;
namespace.activeMutant = staticActivation ? active : undefined;
namespace.hitCount = 0;
namespace.hitLimit = hitLimit;
namespace.shift = shift ?? 0;

// The baseline needs to know which test reaches which switch. A trial notes the same, so that what a surviving
// edit changes in the code a test runs can be told per test, and a control run, whose hits are compared per test.
if (phase === 'baseline' || phase === 'trial' || phase === 'control') {
  // What the functions around targeted edits return, per test: the values themselves only where two runs are compared.
  namespace.returned ??= {};
  namespace.returnedRows = phase !== 'baseline';
  beforeEach(({ task }) => { namespace.currentTestId = task.id; });
  afterEach(() => { namespace.currentTestId = undefined; });
}
if (phase === 'trial' && !staticActivation) beforeAll(() => { namespace.activeMutant = active; });
