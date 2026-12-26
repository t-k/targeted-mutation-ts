import { writeFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, inject } from 'vitest';
import type { ReturnRecords } from './return-effects.mjs';
import type { CapturePolicy, CaptureScope } from './trial-control.mjs';
import type { ThresholdShift } from './value-threshold.mjs';

interface TrialState {
  capture?: CapturePolicy;
  active?: string;
  hitLimit?: number;
  phase?: string;
  foreignMarker?: string;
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

// Only instrumented code sets this flag. Creating a DOM or an unrelated context is harmless.
if (phase === 'baseline' && state.foreignMarker) {
  const { default: vm } = await import('node:vm');
  const patch = Symbol.for('targeted-mutation-ts/vm-observer');
  if (!Reflect.get(vm.Script.prototype, patch)) {
    const { syncBuiltinESMExports } = await import('node:module');
    const flag = 'targeted-mutation-ts/foreign';
    const mark = () => {
      const current = globals[Symbol.for('targeted-mutation-ts/session')] as TrialState | undefined;
      if (current?.phase === 'baseline' && current.foreignMarker) {
        try { writeFileSync(current.foreignMarker, ''); } catch { /* Preserve script semantics. */ }
      }
    };
    // A compiled function or a module can execute long after creation.
    const watch = (context: unknown) => {
      if (!context || typeof context !== 'object') return;
      try {
        if (!Object.hasOwn(context, flag)) Object.defineProperty(context, flag, {
          configurable: true,
          set(value) {
            Object.defineProperty(context, flag, { value, configurable: true, writable: true });
            if (value) mark();
          },
        });
      } catch { /* A sandbox may be non-extensible. */ }
    };
    const observe = <F extends (...args: never[]) => unknown>(fn: F, index: number): F => new Proxy(fn, {
      apply(target, self, args) {
        const context = args[index] === undefined ? (args[index] = {}) : args[index];
        watch(context);
        try {
          return Reflect.apply(target, self, args);
        } finally {
          try { if (context?.[flag]) mark(); } catch { /* Preserve script semantics. */ }
        }
      },
    });
    vm.createContext = new Proxy(vm.createContext, {
      apply(target, self, args) {
        const context = Reflect.apply(target, self, args);
        watch(context);
        return context;
      },
    });
    vm.compileFunction = new Proxy(vm.compileFunction, {
      apply(target, self, args) {
        watch(args[2]?.parsingContext);
        return Reflect.apply(target, self, args);
      },
    });
    if (vm.SourceTextModule) vm.SourceTextModule = new Proxy(vm.SourceTextModule, {
      construct(target, args, ctor) {
        watch(args[1]?.context);
        return Reflect.construct(target, args, ctor);
      },
    });
    vm.Script.prototype.runInContext = observe(vm.Script.prototype.runInContext, 0);
    vm.Script.prototype.runInNewContext = observe(vm.Script.prototype.runInNewContext, 0);
    vm.runInContext = observe(vm.runInContext, 1);
    vm.runInNewContext = observe(vm.runInNewContext, 1);
    Reflect.set(vm.Script.prototype, patch, true);
    syncBuiltinESMExports();
  }
}
