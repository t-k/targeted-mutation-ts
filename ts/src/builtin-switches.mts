import { createHash } from 'node:crypto';
import { tmtIgnoreLineSymbol } from './baseline.mjs';
import { collectMutations, propPlaceholder, relPlaceholder, shiftPlaceholder } from './builtin-mutations.mjs';
import { returnHelper } from './return-effects.mjs';
import { returnSiteLookup } from './return-sites.mjs';
import type { ReturnPlace, ReturnSite } from './return-sites.mjs';
import type { CatchParts, TypeEquivalenceHelper } from './builtin-mutations.mjs';
import { byteOffsets } from './source-text.mjs';
import type { ByteSpan, SourceLocation } from './types.mjs';

interface TargetedMeta {
  operator: string;
  form: string;
  boolean?: boolean;
  thunk?: boolean;
  pureRight?: boolean;
  literalSide?: number;
  leftSpan?: ByteSpan;
  rightSpan?: ByteSpan;
  key?: string;
  spreadKeys?: string[];
  pureProps?: boolean[];
  clampMeta?: { outer: string; inner: string; innerPos: number; pures: boolean[] };
  setElems?: string[];
  regexMeta?: { pattern: string; flags: string; alts: Record<string, string> };
  regexLiteralSpan?: ByteSpan;
  regexLiteralReplacement?: string;
  pureMerge?: boolean;
  guardSteps?: Array<{ kind: string; op?: string; rightRendered?: string; rightSpan?: ByteSpan }>;
  guardTruthMode?: number;
  nullishSafeLoose?: boolean;
  rawRightSpan?: ByteSpan;
  rawRightRendered?: string;
  [key: string]: unknown;
}

interface FullDiagnosticMeta {
  kind?: string;
  target?: string;
  truthMode?: number;
  [key: string]: unknown;
}

interface MutationRecord {
  name: string;
  kind: string;
  start: number;
  end: number;
  replacement: string;
  mutated: string;
  placement: ByteSpan;
  operands?: ByteSpan[];
  operator?: [number, string];
  reportOffset?: number;
  statement?: boolean;
  leading?: boolean;
  named?: string;
  functionBody?: boolean;
  bodyStart?: number;
  bodyEnd?: number;
  shift?: number;
  compareSpan?: [number, number, number, number, string];
  arithmeticSwap?: string;
  optReceiverSpan?: ByteSpan;
  continuesChain?: boolean;
  targeted?: TargetedMeta;
  fullDiagnostic?: FullDiagnosticMeta;
  catchParts?: CatchParts;
  ignored?: string;
  ignoredSourceLine?: number;
  [key: string]: unknown;
}

interface IdentifiedMutant extends MutationRecord {
  id: string;
  sharedWith?: string;
  sharedIds?: string[];
}

interface SwitchGroup extends IdentifiedMutant {
  mutants: IdentifiedMutant[];
}

// A place where a function around an edit returns, noted by the same renderer as the switches.
interface ReturnGroup {
  mutants?: undefined;
  kind: 'return';
  placement: ByteSpan;
  site: ReturnSite;
  place: ReturnPlace;
}

type ProbeRow = unknown[];

export interface RenderedMutant {
  id: string;
  mutatorName: string;
  location: SourceLocation;
  edit: ByteSpan;
  original: string;
  replacement: string;
  source: { edit: ByteSpan; replacement: string };
  operatorSwap?: [number, string];
  targeted?: TargetedMeta;
  fullDiagnostic?: FullDiagnosticMeta;
  sharedWith?: string;
  auditIgnoreReason?: string;
  status?: string;
  statusReason?: string;
  parametric?: { file: string; at: number };
  [key: string]: unknown;
  [key: symbol]: unknown;
}

interface BuiltinSwitchOptions {
  keepShard?: (mutation: MutationRecord, file: string, bytes: Uint32Array) => boolean;
  keep?: (mutation: MutationRecord, text: string) => boolean;
  auditIgnores?: boolean;
  // Note what the functions around targeted edits return, for a session that compares it.
  returns?: boolean;
  trackWorkerSnapshots?: boolean;
  foreignMarker?: string;
  trackLoadedFile?: boolean;
  strykerOnly?: boolean;
  skipTmtIgnore?: boolean;
  typeContext?: { forFile: (file: string) => TypeEquivalenceHelper | null } | null;
  typeEquivalence?: TypeEquivalenceHelper | null;
  selected?: (line: number) => boolean;
  [key: string]: unknown;
}

interface SwitchSubject {
  file: string;
  input: Buffer | string;
  selected?: (line: number) => boolean;
}

interface PreparedSource {
  file: string;
  output: string;
}

// Runtime switches for the built-in mutation set. Expressions become `on(id) ? mutated : (cover(id), original)`;
// blocks, case clauses and removable statements become `if (on(id)) mutated else { cover(id); original }`.
// The helpers speak the test session's protocol: one active mutation and per-test hit counts.
interface HelperSyntax {
  params: (names: string) => string;
  dynamic: (name: string) => string;
  annotation: string;
}
const helpers = ({ params, dynamic, annotation }: HelperSyntax, on: string, cover: string, shift: string, scope: string, cmp: string, loadedComparisons: string[] = [], fileId: string = '', opt: string = '', cond: string = '', rel: string = '', prop: string = '', mark: string = '', path: string = '', handler: string = '', option: string = '', foreignMarker?: string) => `
function ${shift}(${params('value')}) {
  var scope = ${scope}, by = (scope.__stryker__ && scope.__stryker__.shift) || 0;
  if (typeof by !== 'object') return value + by;
  return by.to[0] === 'string' ? by.to[1] : by.to[0] === 'bigint' ? scope.BigInt(by.to[1]) : +by.to[1];
}
function ${on}(${params('id')}) {
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  if (ns.activeMutant !== id) return false;
  if (ns.hitCount !== void 0 && ++ns.hitCount > ns.hitLimit) throw new Error('Mutation hit limit reached (' + ns.hitCount + ')');
  return true;
}
function ${cover}(${annotation ? '..._ids: string[]' : ''}) {
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  ${mark}
  var capture = ns.captureCoverage;
  if (capture === 'none') return;
  var coverage = ns.mutantCoverage || (ns.mutantCoverage = { static: {}, perTest: {} });
  var counts = ns.currentTestId ? (coverage.perTest[ns.currentTestId] || (coverage.perTest[ns.currentTestId] = {})) : coverage.static;
  for (var i = 0; i < arguments.length; i++) {
    var id = arguments[i];
    if (capture && typeof capture === 'object' && (capture.ids ? !scope.Object.prototype.hasOwnProperty.call(capture.ids, id) : capture.only !== id)) continue;
    counts[id] = (counts[id] || 0) + 1;
  }
}
(function() {
  var scope = ${scope}, ns = scope.__stryker__;
  if (!ns) {
    ns = {};
    try { scope.Object.defineProperty(scope, '__stryker__', { value: ns, enumerable: false, writable: true, configurable: true }); }
    catch (e) { scope.__stryker__ = ns; }
  }
  if (${JSON.stringify(Boolean(fileId))}) {
    ${mark}
    var lf = ns.loadedFiles || (ns.loadedFiles = []);
    var fid = ${JSON.stringify(fileId)};
    if (lf.indexOf(fid) < 0) lf.push(fid);
  }
})();
${loadedComparisons.length ? `function ${cmp}(${params('site, op, lhs, rhs')}) {
  var run = ${dynamic(cmp)}.run;
  if (!run) ${dynamic(cmp)}.run = run = (function() {
  var scope = ${scope}, sessionKey = scope.Symbol.for('targeted-mutation-ts/session');
  function diffCmp(${params('a1, b1, a2, b2')}) {
    var r1 = ((a1 % 4) + 4) % 4, q1 = (a1 - r1) / 4;
    var s1 = ((b1 % 4) + 4) % 4, p1 = (b1 - s1) / 4;
    var dq1 = q1 - p1, dr1 = r1 - s1;
    if (dr1 < 0) { dq1 -= 1; dr1 += 4; }
    var r2 = ((a2 % 4) + 4) % 4, q2 = (a2 - r2) / 4;
    var s2 = ((b2 % 4) + 4) % 4, p2 = (b2 - s2) / 4;
    var dq2 = q2 - p2, dr2 = r2 - s2;
    if (dr2 < 0) { dq2 -= 1; dr2 += 4; }
    return dq1 < dq2 ? -1 : dq1 > dq2 ? 1 : dr1 < dr2 ? -1 : dr1 > dr2 ? 1 : 0;
  }
  // A value that is no safe integer is kept as text, a Date by its own time: valueOf is not called again.
  function keep(${params('value')}) {
    var type = typeof value;
    if (type === 'number' || type === 'bigint') return [type, scope.String(value)];
    if (type === 'string') return value.length > 256 ? null : [type, value];
    try { return type === 'object' && value ? ['Date', scope.String(scope.Date.prototype.getTime.call(value))] : null; } catch (notDate) { return null; }
  }
  return function(${params('site, op, lhs, rhs')}) {
  var ns = scope.__stryker__ || (scope.__stryker__ = {});
  var state = scope[sessionKey];
  ${foreignMarker ? 'if (!state) ' + cmp + 'Foreign(scope);' : ''}
  var rec = state && (state.phase === 'baseline' || state.phase === 'boot');
  var safe = rec && typeof lhs === 'number' && typeof rhs === 'number' && lhs % 1 === 0 && rhs % 1 === 0 &&
    lhs >= -9007199254740991 && lhs <= 9007199254740991 && rhs >= -9007199254740991 && rhs <= 9007199254740991;
  var result, threw = true;
  try {
    result = op === '<' ? lhs < rhs : op === '<=' ? lhs <= rhs : op === '>' ? lhs > rhs : lhs >= rhs;
    threw = false;
    return result;
  } finally {
    if (rec) {
      try {
        ${mark}
        var map = ns.comparisons || (ns.comparisons = {});
        var test = state.phase === 'boot' ? '' : ((ns.comparisonTest ? ns.comparisonTest() : ns.currentTestId) || '');
        var byTest = map[site] || (map[site] = {});
        var slot = byTest[test] || (byTest[test] = { rows: [], overflow: false, invalid: false });
        // JSON serializes -0 as 0, but selecting the other operand can change its sign.
        if (safe && (1 / lhs === -Infinity || 1 / rhs === -Infinity)) slot.negativeZero = true;
        if (threw || !safe) {
          slot.invalid = true;
          var left = threw ? null : keep(lhs), right = left && keep(rhs);
          if (!right) slot.opaque = true;
          else if (slot.values && slot.values.length >= 1024) slot.opaque = ns.valuesCapped = true;
          else (slot.values || (slot.values = [])).push([left, right, result]);
        } else if (slot.rows.length < 1024) {
          slot.rows.push([lhs, rhs, result]);
        } else {
          slot.overflow = true;
          var ex = slot.extrema || (slot.extrema = {});
          if (slot.rows.length > 0 && rhs !== slot.rows[0][1] && !ex.altRhs) ex.altRhs = [lhs, rhs, result];
          if (result) {
            if (!ex.minTrue || diffCmp(lhs, rhs, ex.minTrue[0], ex.minTrue[1]) < 0) ex.minTrue = [lhs, rhs, true];
            if (!ex.maxTrue || diffCmp(lhs, rhs, ex.maxTrue[0], ex.maxTrue[1]) > 0) ex.maxTrue = [lhs, rhs, true];
          } else {
            if (!ex.minFalse || diffCmp(lhs, rhs, ex.minFalse[0], ex.minFalse[1]) < 0) ex.minFalse = [lhs, rhs, false];
            if (!ex.maxFalse || diffCmp(lhs, rhs, ex.maxFalse[0], ex.maxFalse[1]) > 0) ex.maxFalse = [lhs, rhs, false];
          }
        }
      } catch (ignoreRecErr) {}
    }
  }
  };
  })();
  return run(site, op, lhs, rhs);
}
${foreignMarker ? `function ${cmp}Foreign(${params('scope')}) {
  try {
    var key = 'targeted-mutation-ts/foreign';
    if (scope[key]) return;
    scope[key] = true;
    if (scope.process) scope.process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(foreignMarker)}, '');
  } catch (ignored) {}
}` : ''}
(function() {
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  ${foreignMarker ? "if (!scope[scope.Symbol.for('targeted-mutation-ts/session')]) " + cmp + "Foreign(scope);" : ''}
  var loaded = ns.loadedComparisons || (ns.loadedComparisons = []);
  var items = ${JSON.stringify(loadedComparisons)};
  for (var i = 0; i < items.length; i++) if (loaded.indexOf(items[i]) < 0) loaded.push(items[i]);
})();
` : ''}${opt ? `function ${opt}(${params('id, val, isInner, hasOuter')}) {
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  if (isInner && ns.__optShort) {
    if (!hasOuter) ns.__optShort = 0;
    return val;
  }
  var isNullish = val === null || val === void 0;
  if (hasOuter) ns.__optShort = isNullish ? 1 : 0;
  else if (isInner) ns.__optShort = 0;
  try {
    var state = scope[scope.Symbol.for('targeted-mutation-ts/session')];
    if (state && state.phase === 'baseline') {
      ${mark}
      var seen = ns.observed || (ns.observed = {}), test = ns.currentTestId || '';
      var entry = seen[id] || (seen[id] = { tests: {} }), counts = entry.tests[test] || (entry.tests[test] = [0, 0, 0]);
      if (isNullish) {
        counts[1]++;
        if (!entry.differ) entry.differ = [val === null ? 'null' : 'undefined'];
      } else {
        counts[0]++;
        if (!entry.agree) entry.agree = [typeof val];
      }
    }
  } catch (ignoreOptErr) {}
  return val;
}
` : ''}${cond ? `function ${cond}(${params('tId, fId, truthMode, val')}) {
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  try {
    var state = scope[scope.Symbol.for('targeted-mutation-ts/session')];
    if (state && state.phase === 'baseline') {
      ${mark}
      var seen = ns.observed || (ns.observed = {}), test = ns.currentTestId || '';
      var useTruth = truthMode === 1 || (truthMode === 2 && typeof scope.Boolean === 'function' &&
        scope.Boolean.name === 'Boolean' && scope.Function.prototype.toString.call(scope.Boolean).indexOf('[native code]') >= 0 &&
        scope.Boolean(0) === false && scope.Boolean(1) === true);
      var tSame = useTruth ? !!val : val === true;
      var fSame = useTruth ? !val : val === false;
      var tv = typeof val, shown;
      if (val === null) shown = 'null';
      else if (val === void 0) shown = 'undefined';
      else if (tv === 'number' || tv === 'boolean') shown = '' + val;
      else if (tv === 'string') {
        var acc = '"', si, lim = val.length < 40 ? val.length : 40;
        for (si = 0; si < lim; si++) acc += val[si];
        shown = acc + (val.length > 40 ? '..."' : '"');
      } else shown = tv;
      if (tId) {
        var te = seen[tId] || (seen[tId] = { tests: {} }), tc = te.tests[test] || (te.tests[test] = [0, 0, 0]);
        if (tSame) { tc[0]++; if (!te.agree) te.agree = [shown]; }
        else { tc[1]++; if (!te.differ) te.differ = [shown]; }
      }
      if (fId) {
        var fe = seen[fId] || (seen[fId] = { tests: {} }), fc = fe.tests[test] || (fe.tests[test] = [0, 0, 0]);
        if (fSame) { fc[0]++; if (!fe.agree) fe.agree = [shown]; }
        else { fc[1]++; if (!fe.differ) fe.differ = [shown]; }
      }
    }
  } catch (ignoreCondErr) {}
  return val;
}
` : ''}${rel ? `function ${rel}(${params('op, a, b')}) {
  var ta = typeof a, tb = typeof b;
  var pa = a === null || a === void 0 || ta === 'number' || ta === 'string' || ta === 'boolean' || ta === 'bigint';
  var pb = b === null || b === void 0 || tb === 'number' || tb === 'string' || tb === 'boolean' || tb === 'bigint';
  if (!pa || !pb) throw { __tmtRelAbort: 1 };
  return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
}
` : ''}${prop ? `function ${prop}(${params('obj, key')}) {
  var scope = ${scope};
  if (obj === null || obj === void 0) throw { __tmtPropAbort: 1 };
  var t = typeof obj;
  if (t !== 'object' && t !== 'function') throw { __tmtPropAbort: 1 };
  var ut = ${dynamic(prop)}.u !== void 0 ? ${dynamic(prop)}.u : (${dynamic(prop)}.u = typeof scope.process === 'object' && scope.process && typeof scope.process.getBuiltinModule === 'function' ? scope.process.getBuiltinModule('node:util').types : null);
  var isProxy = ut ? ut.isProxy : null;
  if (!isProxy || isProxy(obj)) throw { __tmtPropAbort: 1 };
  var d = scope.Object.getOwnPropertyDescriptor(obj, key);
  if (!d) {
    if (scope.Object.getPrototypeOf(obj) === scope.Object.prototype) {
      var pd = scope.Object.getOwnPropertyDescriptor(scope.Object.prototype, key);
      if (!pd) return void 0;
      if ('value' in pd) return pd.value;
    }
    throw { __tmtPropAbort: 1 };
  }
  if ('value' in d) return d.value;
  throw { __tmtPropAbort: 1 };
}
` : ''}${path ? `function ${path}(${params('id, failed, error, startedIn')}) {
  // Which tests start the protected code (failed is 0) and in which of them its error path runs (1).
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  function kindOf(${params('value')}) {
    if (value === null || typeof value !== 'object') return value === null ? 'null' : typeof value;
    var types = typeof scope.process === 'object' && scope.process && typeof scope.process.getBuiltinModule === 'function' ? scope.process.getBuiltinModule('node:util').types : null;
    if (!types || !types.isNativeError(value)) return 'object';
    // The name alone: a message can hold what the program worked on. No getter and no Proxy trap runs for it.
    for (var cur = value, depth = 0; cur && depth < 16 && !types.isProxy(cur); depth++) {
      var named = scope.Object.getOwnPropertyDescriptor(cur, 'name');
      if (named) return typeof named.value === 'string' ? named.value : 'Error';
      cur = scope.Object.getPrototypeOf(cur);
    }
    return 'Error';
  }
  try {
    var state = scope[scope.Symbol.for('targeted-mutation-ts/session')];
    if (!state || state.phase !== 'baseline') return;
    ${mark}
    var test = startedIn === void 0 ? ns.currentTestId || '' : startedIn;
    var seen = ns.observed || (ns.observed = {}), entry = seen[id] || (seen[id] = { tests: {} });
    var counts = entry.tests[test] || (entry.tests[test] = [0, 0, 0]);
    counts[failed]++;
    if (failed && !entry.differ) entry.differ = [kindOf(error)];
  } catch (ignorePathErr) {}
}
` : ''}${handler ? `function ${handler}(${params('id, fn')}) {
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  var state = scope[scope.Symbol.for('targeted-mutation-ts/session')];
  if (typeof fn !== 'function' || !state || state.phase !== 'baseline') return fn;
  // The handler runs later, maybe while another test is the current one.
  var startedIn = ns.currentTestId || '';
  ${path}(id, 0, void 0, startedIn);
  return function (${annotation ? 'this: any, error: any' : 'error'}) {
    ${path}(id, 1, error, startedIn);
    return scope.Reflect.apply(fn, this, arguments);
  };
}
` : ''}${option ? `function ${option}(${params('dropped, options')}) {
  // Whether each option had a value. Text is named by its type alone: an option can hold a token.
  var scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  try {
    var state = scope[scope.Symbol.for('targeted-mutation-ts/session')];
    if (state && state.phase === 'baseline') {
      ${mark}
      var seen = ns.observed || (ns.observed = {}), test = ns.currentTestId || '';
      for (var i = 0; i < dropped.length; i++) {
        var entry = seen[dropped[i][0]] || (seen[dropped[i][0]] = { tests: {} }), counts = entry.tests[test] || (entry.tests[test] = [0, 0, 0]);
        var value = options[dropped[i][1]], type = typeof value;
        if (value === void 0) counts[0]++;
        else {
          counts[1]++;
          if (!entry.differ) entry.differ = [value === null ? 'null' : type === 'boolean' || type === 'number' ? '' + value : type];
        }
      }
    }
  } catch (ignoreOptionErr) {}
  return options;
}
` : ''}`;
// The probe of the targeted rules. It takes the operands of one expression, the right one of a logical operator as a
// function, and returns what the expression gives: with the active edit when one of the site's edits is on. While
// the baseline is recorded it also notes, for every edit of the site and per test, whether the edit would have
// given the same value after evaluating the same operands.
const probe = ({ params, dynamic, annotation }: HelperSyntax, see: string, table: string, cover: string, scope: string, rows: ProbeRow[], mark: string) => `
function ${table}(${params('i')}) {
  return (${dynamic(table)}.rows || (${dynamic(table)}.rows = ${JSON.stringify(rows)}))[i];
}
function ${see}(${params('i, l, r, r2, g')}) {
  var site = ${table}(i), op = site[0], edits = site[2], kind = site[6], scope = ${scope}, ns = scope.__stryker__ || (scope.__stryker__ = {});
  var utilTypes = ${dynamic(table)}.u !== void 0 ? ${dynamic(table)}.u : (${dynamic(table)}.u = typeof scope.process === 'object' && scope.process && typeof scope.process.getBuiltinModule === 'function' ? scope.process.getBuiltinModule('node:util').types : null);
  var isProxy = utilTypes ? utilTypes.isProxy : null;
  var isTypedArray = utilTypes ? utilTypes.isTypedArray : null;
  function safeProtoMethod(${params('proto, name')}) {
    var d = scope.Object.getOwnPropertyDescriptor(proto, name);
    return d && 'value' in d && typeof d.value === 'function' ? d.value : null;
  }
  var strMethods = ${dynamic(table)}.s || (${dynamic(table)}.s = { indexOf: safeProtoMethod(scope.String.prototype, 'indexOf'), lastIndexOf: safeProtoMethod(scope.String.prototype, 'lastIndexOf'), includes: safeProtoMethod(scope.String.prototype, 'includes'), replace: safeProtoMethod(scope.String.prototype, 'replace'), replaceAll: safeProtoMethod(scope.String.prototype, 'replaceAll') });
  var arrMethods = ${dynamic(table)}.a || (${dynamic(table)}.a = { includes: safeProtoMethod(scope.Array.prototype, 'includes'), every: safeProtoMethod(scope.Array.prototype, 'every'), some: safeProtoMethod(scope.Array.prototype, 'some'),
    find: safeProtoMethod(scope.Array.prototype, 'find'), findLast: safeProtoMethod(scope.Array.prototype, 'findLast'), findIndex: safeProtoMethod(scope.Array.prototype, 'findIndex'), findLastIndex: safeProtoMethod(scope.Array.prototype, 'findLastIndex') });
  function isNativeFn(${params('fn')}) {
    try { return typeof fn === 'function' && scope.Function.prototype.toString.call(fn).indexOf('[native code]') >= 0; } catch (e) { return false; }
  }
  function getMathMethods() {
    if (${dynamic(table)}.m !== void 0) return ${dynamic(table)}.m;
    try {
      var m = scope.Math;
      if (!m || typeof m !== 'object' || (isProxy && isProxy(m))) return (${dynamic(table)}.m = { min: null, max: null });
      var mn = safeProtoMethod(m, 'min'), mx = safeProtoMethod(m, 'max');
      function validMathFn(${params('fn, expectedName')}) {
        if (!fn || (isProxy && isProxy(fn)) || !isNativeFn(fn)) return false;
        var nd = scope.Object.getOwnPropertyDescriptor(fn, 'name');
        var ld = scope.Object.getOwnPropertyDescriptor(fn, 'length');
        return Boolean(nd && 'value' in nd && nd.value === expectedName && ld && 'value' in ld && ld.value === 2);
      }
      return (${dynamic(table)}.m = { min: validMathFn(mn, 'min') ? mn : null, max: validMathFn(mx, 'max') ? mx : null });
    } catch (e) {
      return (${dynamic(table)}.m = { min: null, max: null });
    }
  }
  function numMin(${params('a, b')}) { return a !== a || b !== b ? NaN : (a === 0 && b === 0 ? (1 / a < 0 || 1 / b < 0 ? -0 : 0) : a < b ? a : b); }
  function numMax(${params('a, b')}) { return a !== a || b !== b ? NaN : (a === 0 && b === 0 ? (1 / a > 0 || 1 / b > 0 ? 0 : -0) : a > b ? a : b); }
  function isPlainDataObj(${params('v')}) {
    if (v === null || v === void 0) return true;
    if (typeof v !== 'object' || (isProxy && isProxy(v))) return false;
    try {
      var ks = scope.Reflect.ownKeys(v), ki;
      for (ki = 0; ki < ks.length; ki++) {
        var desc = scope.Object.getOwnPropertyDescriptor(v, ks[ki]);
        if (desc && desc.enumerable && !('value' in desc)) return false;
      }
      return true;
    } catch (e) { return false; }
  }
  function isRegExp(${params('v')}) {
    if (utilTypes) return utilTypes.isRegExp(v);
    try { return v instanceof scope.RegExp; } catch (e) { return false; }
  }
  function isMap(${params('v')}) {
    if (utilTypes) return utilTypes.isMap(v);
    try { return v instanceof scope.Map; } catch (e) { return false; }
  }
  // Whether the property a caller asks for with in could be an inherited one: not on an object without a
  // prototype, and not for an index. Unknown (true) where a Proxy would answer.
  function mayInherit(${params('key, object')}) {
    if (typeof key === 'number') return false;
    if (object === null || (typeof object !== 'object' && typeof object !== 'function') || !isProxy || isProxy(object)) return true;
    return scope.Object.getPrototypeOf(object) !== null;
  }
  function isolatedRegexTest(${params('pat, flags, text')}) {
    if (${dynamic(table)}.v === void 0) {
      try {
        var vmMod = typeof scope.process === 'object' && scope.process && typeof scope.process.getBuiltinModule === 'function' ? scope.process.getBuiltinModule('node:vm') : null;
        ${dynamic(table)}.v = vmMod ? vmMod.runInNewContext('(function(p,f,s){return new RegExp(p,f).test(s);})') : null;
      } catch (e) { ${dynamic(table)}.v = null; }
    }
    return ${dynamic(table)}.v ? ${dynamic(table)}.v(pat, flags, text) : null;
  }
  var logical = kind === 'l', missing = l === null || l === void 0, k, form;
  var taken = op === '&&' ? !!l : op === '||' ? !l : missing;
  var constant = op === '&&' ? true : op === '||' ? false : void 0;
  function equal(${params('operator, a, b')}) { return operator === '===' ? a === b : operator === '!==' ? a !== b : operator === '==' ? a == b : a != b; }
  // An operation on values: arithmetic, the functions of Math, and the ends of a sequence.
  function apply(${params('o, a, b, c')}) {
    switch (o) {
      case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '%': return a % b;
      case 'max': return Math.max(a, b); case 'min': return Math.min(a, b);
      case 'floor': return Math.floor(a); case 'ceil': return Math.ceil(a); case 'round': return Math.round(a); case 'trunc': return Math.trunc(a);
      case 'idx0': return a[0]; case 'idxLast': return a[a.length - 1]; case 'at0': return a.at(0); case 'at-1': return a.at(-1);
      case 'find': return a.find(b); case 'findLast': return a.findLast(b); case 'findIndex': return a.findIndex(b);
      case 'findLastIndex': return a.findLastIndex(b); case 'indexOf': return a.indexOf(b); case 'lastIndexOf': return a.lastIndexOf(b);
      case 'startsWith': return a.startsWith(b); case 'endsWith': return a.endsWith(b); case 'includes': return a.includes(b);
      case 'replace': return a.replace(b, c); case 'replaceAll': return a.replaceAll(b, c);
      case 'in': return a in b; case 'hasOwn': return scope.Object.hasOwn(b, a);
      case 'copyArray': return [...a]; case 'copyObject': return { ...a };
      case 'sort': return a.sort(b); case 'toSorted': return a.toSorted(b); default: return op === 'sort' ? a.sort() : a.toSorted();
    }
  }
  function callMethod(${params('methodName')}) {
    var fn = l[methodName];
    var a1 = r();
    if (site[7] === 3) {
      var a2 = r2();
      return scope.Reflect.apply(fn, l, [a1, a2]);
    }
    return scope.Reflect.apply(fn, l, [a1]);
  }
  function callClamp(${params('mode')}) {
    var cm = site[8], oMath, oFn, iMath, iFn, v0, v1, v2, iv;
    if (mode === 'orig') {
      oMath = scope.Math;
      oFn = oMath[cm.outer];
      if (cm.innerPos === 0) {
        iMath = scope.Math;
        iFn = iMath[cm.inner];
        v0 = l[0](); v1 = l[1]();
        iv = scope.Reflect.apply(iFn, iMath, [v0, v1]);
        v2 = l[2]();
        return scope.Reflect.apply(oFn, oMath, [iv, v2]);
      }
      v0 = l[0]();
      iMath = scope.Math;
      iFn = iMath[cm.inner];
      v1 = l[1](); v2 = l[2]();
      iv = scope.Reflect.apply(iFn, iMath, [v1, v2]);
      return scope.Reflect.apply(oFn, oMath, [v0, iv]);
    }
    if (mode === 'dropOuter') {
      iMath = scope.Math;
      iFn = iMath[cm.inner];
      return cm.innerPos === 0
        ? scope.Reflect.apply(iFn, iMath, [l[0](), l[1]()])
        : scope.Reflect.apply(iFn, iMath, [l[1](), l[2]()]);
    }
    oMath = scope.Math;
    oFn = oMath[cm.outer];
    var keepA = mode === 'dropInnerB';
    return cm.innerPos === 0
      ? scope.Reflect.apply(oFn, oMath, [keepA ? l[0]() : l[1](), l[2]()])
      : scope.Reflect.apply(oFn, oMath, [l[0](), keepA ? l[1]() : l[2]()]);
  }
  function makeArrayWithout(${params('src, skipIdx')}) {
    if (skipIdx < 0) return src;
    var out${annotation} = [], idx;
    for (idx = 0; idx < src.length; idx++) {
      if (idx !== skipIdx) scope.Object.defineProperty(out, out.length, { value: src[idx], enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  function callLiteralIncludes(${params('skipIdx')}) {
    var arr = makeArrayWithout(l, skipIdx);
    var fn = arr.includes;
    var arg = r();
    return scope.Reflect.apply(fn, arr, [arg]);
  }
  function callRegexTest(${params('reFactory')}) {
    var re = reFactory();
    var fn = re.test;
    var arg = r();
    return scope.Reflect.apply(fn, re, [arg]);
  }
  function buildSpread(${params('skipIndex')}) {
    var keys = site[8], out = { ...l }, m;
    for (m = 0; m < keys.length; m++) {
      if (m === skipIndex) continue;
      scope.Object.defineProperty(out, keys[m], { value: r[m](), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  function edited(${params('f')}) {
    if (kind === 'c') return l;
    if (kind === 'p') return buildSpread(Number(f.slice(5)));
    if (kind === 'r') return callMethod(f);
    if (kind === 'k') return callClamp(f);
    if (kind === 'u') return callLiteralIncludes(Number(f.slice(6)));
    if (kind === 'g') { var cb = { ...r() }; return { ...cb, ...l() }; }
    if (kind === 'x') return callRegexTest(l[f]);
    if (kind !== 'e') return apply(f, l, r, r2);
    if (f === 'true') return true;
    if (f === 'false') return false;
    if (f === 'loose') return equal(op.slice(0, 2), l, r);
    if (f === 'strict') return equal(op + '=', l, r);
    var subject = site[3] ? l : r, other = (site[3] ? r : l) === null ? void 0 : null;
    return (subject === other) === (op === '==');
  }
  function original() {
    if (logical) return taken ? r() : l;
    if (kind === 'e') return equal(op, l, r);
    if (kind === 'p') return buildSpread(-1);
    if (kind === 'r') return callMethod(op);
    if (kind === 'k') return callClamp('orig');
    if (kind === 'u') return callLiteralIncludes(-1);
    if (kind === 'g') { var ca = { ...l() }; return { ...ca, ...r() }; }
    if (kind === 'x') return callRegexTest(l.orig);
    return apply(op, l, r, r2);
  }
  function plain(${params('v')}) { return v === null || (typeof v !== 'object' && typeof v !== 'function'); }
  // An array of the built-in kind with the same elements: slice would call the constructor of a subclass.
  function copy(${params('a')}) {
    var plainArray = [], n;
    plainArray.length = a.length;
    for (n = 0; n < a.length; n++) if (n in a) plainArray[n] = a[n];
    return plainArray;
  }
  function is(${params('a, b')}) { return a === b ? a !== 0 || 1 / a === 1 / b : a !== a && b !== b; }
  // Whether the edit gives the same, where the operation can be worked out again without an effect: on plain
  // values and numbers, and on arrays and text for their ends. Otherwise it is not known (null).
  function alike(${params('f, value')}) {
    var sequence = scope.Array.isArray(l);
    if (op === 'sort' || op === 'toSorted') {
      // The order without the comparison is the order of the elements as text. For numbers and text that can be
      // worked out on a copy; anything else would be converted by its own code.
      var from = op === 'sort' ? unsorted : l, n;
      // Only the sort of the built-in arrays is known: a subclass may have one of its own.
      if (!scope.Array.isArray(from) || !scope.Array.isArray(value) || from.length !== value.length || l[op] !== scope.Array.prototype[op]) return null;
      for (n = 0; n < from.length; n++) if (!(n in from) || (typeof from[n] !== 'number' && typeof from[n] !== 'string')) return null;
      var other = copy(from).sort();
      for (n = 0; n < other.length; n++) if (!is(other[n], value[n])) return false;
      return true;
    }
    if (op === 'in') {
      // A Proxy on the way up would run a trap, and an object as the key would be converted again.
      if ((typeof l !== 'string' && typeof l !== 'number' && typeof l !== 'symbol') || !isProxy) return null;
      for (var up = r, steps = 0; up !== null; up = scope.Object.getPrototypeOf(up)) if (++steps > 64 || isProxy(up)) return null;
      return value === scope.Object.prototype.hasOwnProperty.call(r, l);
    }
    if (op === 'get') {
      // Only for a plain map of this program: a subclass may answer has in its own way.
      if (!isMap(l) || !scope.Map || scope.Object.getPrototypeOf(l) !== scope.Map.prototype || scope.Object.getOwnPropertyDescriptor(l, 'get') ||
          scope.Object.getOwnPropertyDescriptor(l, 'has')) return null;
      var hasFn = safeProtoMethod(scope.Map.prototype, 'has'), getFn = safeProtoMethod(scope.Map.prototype, 'get');
      if (!isNativeFn(hasFn) || !isNativeFn(getFn)) return null;
      return !!value === scope.Reflect.apply(hasFn, l, [arg1]);
    }
    if (op === 'startsWith' || op === 'endsWith') {
      var incFn = safeProtoMethod(scope.String.prototype, f);
      if (typeof l !== 'string' || !plain(arg1) || !incFn || incFn !== strMethods[f]) return null;
      try { return is(value, scope.Reflect.apply(incFn, l, [arg1])); } catch (error) { return false; }
    }
    if (op === 'replace' || op === 'replaceAll') {
      var repFn = safeProtoMethod(scope.String.prototype, f);
      if (typeof l !== 'string' || !plain(arg1) || !plain(arg2) || !repFn || repFn !== strMethods[f]) return null;
      try { return is(value, scope.Reflect.apply(repFn, l, [arg1, arg2])); } catch (error) { return false; }
    }
    if ((op === 'max' || op === 'min') && kind === 'r') {
      if (!mathPreOk || typeof arg1 !== 'number' || typeof arg2 !== 'number') return null;
      return is(value, f === 'max' ? numMax(arg1, arg2) : numMin(arg1, arg2));
    }
    if (op === 'every' || op === 'some') {
      if (!qPreOk) return null;
      if (qPreLen === 0) return false;
      if (qPreLen === 1 && qPreDense0) return true;
      return null;
    }
    if (kind === 'a' ? !plain(l) || !plain(r) : kind === 'm' ? typeof l !== 'number' || (site[7] === 2 && typeof r !== 'number')
      : (!sequence && typeof l !== 'string') || ((op === 'indexOf' || op === 'lastIndexOf') && typeof l === 'string' && (!plain(r) || l[f] !== strMethods[f]))) return null;
    // The callback of a search would run again: with at most one element both ends of the built-in searches visit
    // the same index with the same arguments, so they are the same search with the same effects. Only what held
    // before the call counts, since the callback may change the array.
    if (findPreAlt !== void 0) return findPreOk && findPreLen <= 1 && f === findPreAlt ? true : null;
    try {
      return is(value, apply(f, l, r, r2));
    } catch (error) {
      return false;
    }
  }
  function show(${params('v')}) {
    var t = typeof v;
    if (v === null) return 'null';
    if (v === void 0) return 'undefined';
    if (t === 'string') {
      var sa = '"', si, sl = v.length < 40 ? v.length : 40;
      for (si = 0; si < sl; si++) sa += v[si];
      return sa + (v.length > 40 ? '..."' : '"');
    }
    return t === 'number' ? (v === 0 && 1 / v < 0 ? '-0' : '' + v) : t === 'boolean' ? '' + v : t === 'bigint' ? v + 'n'
      : typeof isProxy === 'function' && !isProxy(v) && scope.Array.isArray(v) ? 'array of ' + v.length : t;
  }
  if (ns.activeMutant !== void 0) for (k = 0; k < edits.length; k++) if (edits[k][0] === ns.activeMutant) form = edits[k][1];
  if (form !== void 0) {
    if (ns.hitCount !== void 0 && ++ns.hitCount > ns.hitLimit) throw new Error('Mutation hit limit reached (' + ns.hitCount + ')');
    if (!logical) return edited(form);
    if (form === 'left') return r();
    if (form === 'right') return taken ? (r(), constant) : l;
    return (form === 'or' ? !l : missing) ? r() : l;
  }
  ${cover}.apply(null, site[4]);
  var state = scope[scope.Symbol.for('targeted-mutation-ts/session')];
  if (!state || state.phase !== 'baseline') return original();
  // Whether both ends of a search are the built-in searches of a plain array, and its length, before the call.
  // No method of the program's strings is called here: they may have been replaced.
  var findPreAlt = op === 'find' ? 'findLast' : op === 'findLast' ? 'find' : op === 'findIndex' ? 'findLastIndex' : op === 'findLastIndex' ? 'findIndex' : void 0;
  var findPreOk = false, findPreLen = -1;
  if (findPreAlt !== void 0 && l != null && typeof isProxy === 'function' && !isProxy(l) && scope.Array.isArray(l)) {
    try {
      var findOrig = safeProtoMethod(scope.Array.prototype, op), findAlt = safeProtoMethod(scope.Array.prototype, findPreAlt);
      if (scope.Object.getPrototypeOf(l) === scope.Array.prototype && findOrig && findAlt && findOrig === arrMethods[op] &&
          findAlt === arrMethods[findPreAlt] && isNativeFn(findOrig) && isNativeFn(findAlt) &&
          !scope.Object.getOwnPropertyDescriptor(l, op) && !scope.Object.getOwnPropertyDescriptor(l, findPreAlt)) {
        findPreOk = true;
        findPreLen = l.length;
      }
    } catch (error) { findPreOk = false; }
  }
  // An operation that throws is observed too: an edit that evaluates the same right side throws as well, and any other differs.
  // A sort in place loses the order it started from.
  var value${annotation}, threw = true, unsorted = op === 'sort' && scope.Array.isArray(l) ? copy(l) : void 0, spreadBase${annotation}, spreadVals${annotation}, arg1${annotation}, arg2${annotation}, clampVals${annotation}, clampBuiltins${annotation}, mergeA${annotation}, mergeB${annotation}, mergePure = false, litFn${annotation}, regexFn${annotation}, regexProto${annotation}, qPreOk = false, qPreLen = -1, qPreDense0 = false, mathPreOk = false;
  try {
    if (kind === 'p') {
      spreadBase = { ...l };
      spreadVals = [];
      value = { ...spreadBase };
      var spreadKeys = site[8], sm;
      for (sm = 0; sm < spreadKeys.length; sm++) {
        var sv = r[sm]();
        spreadVals[sm] = sv;
        scope.Object.defineProperty(value, spreadKeys[sm], { value: sv, enumerable: true, writable: true, configurable: true });
      }
    } else if (kind === 'r') {
      var origFn = l[op];
      var mm = null;
      if ((op === 'max' || op === 'min') && l === scope.Math && (!isProxy || !isProxy(l))) {
        try {
          mm = getMathMethods();
          var mAlt = op === 'max' ? 'min' : 'max';
          var altFnPre = safeProtoMethod(l, mAlt);
          mathPreOk = Boolean(mm[op] && mm[mAlt] && origFn === mm[op] && altFnPre === mm[mAlt]);
        } catch (error) { mathPreOk = false; }
      }
      arg1 = r();
      if ((op === 'every' || op === 'some') && l != null && (!isProxy || !isProxy(l)) && scope.Array.isArray(l)) {
        try {
          var qAlt = op === 'every' ? 'some' : 'every';
          var qProto = scope.Object.getPrototypeOf(l);
          var qOrigCur = safeProtoMethod(scope.Array.prototype, op);
          var qAltCur = safeProtoMethod(scope.Array.prototype, qAlt);
          if (qProto === scope.Array.prototype && qOrigCur && qAltCur && origFn === qOrigCur && qOrigCur === arrMethods[op] && qAltCur === arrMethods[qAlt] &&
              !scope.Object.getOwnPropertyDescriptor(l, op) && !scope.Object.getOwnPropertyDescriptor(l, qAlt)) {
            qPreOk = true;
            qPreLen = l.length;
            qPreDense0 = qPreLen === 1 && scope.Object.prototype.hasOwnProperty.call(l, 0);
          }
        } catch (error) { qPreOk = false; }
      }
      if (site[7] === 3) {
        arg2 = r2();
        if (mathPreOk && mm) {
          try {
            var mAltPost = op === 'max' ? 'min' : 'max';
            if (safeProtoMethod(l, mAltPost) !== mm[mAltPost]) mathPreOk = false;
          } catch (error) { mathPreOk = false; }
        }
        value = scope.Reflect.apply(origFn, l, [arg1, arg2]);
      } else {
        value = scope.Reflect.apply(origFn, l, [arg1]);
      }
    } else if (kind === 'k') {
      var cm = site[8], oMath = scope.Math, oFn = oMath[cm.outer], iMath, iFn;
      if (cm.innerPos === 0) {
        iMath = scope.Math;
        iFn = iMath[cm.inner];
        var cv0 = l[0](), cv1 = l[1](), civ = scope.Reflect.apply(iFn, iMath, [cv0, cv1]), cv2 = l[2]();
        clampVals = [cv0, cv1, cv2];
        value = scope.Reflect.apply(oFn, oMath, [civ, cv2]);
      } else {
        var cu0 = l[0]();
        iMath = scope.Math;
        iFn = iMath[cm.inner];
        var cu1 = l[1](), cu2 = l[2](), ciu = scope.Reflect.apply(iFn, iMath, [cu1, cu2]);
        clampVals = [cu0, cu1, cu2];
        value = scope.Reflect.apply(oFn, oMath, [cu0, ciu]);
      }
      clampBuiltins = isNativeFn(oFn) && isNativeFn(iFn);
    } else if (kind === 'u') {
      var litArr = makeArrayWithout(l, -1);
      litFn = litArr.includes;
      arg1 = r();
      value = scope.Reflect.apply(litFn, litArr, [arg1]);
    } else if (kind === 'g') {
      var rawA = l();
      var pureA = isPlainDataObj(rawA);
      mergeA = { ...rawA };
      var rawB = r();
      var pureB = isPlainDataObj(rawB);
      mergeB = { ...rawB };
      mergePure = Boolean(site[8]) && pureA && pureB;
      value = { ...mergeA, ...mergeB };
    } else if (kind === 'x') {
      var origRe = l.orig();
      regexProto = scope.Object.getPrototypeOf(origRe);
      regexFn = origRe.test;
      arg1 = r();
      value = scope.Reflect.apply(regexFn, origRe, [arg1]);
    } else {
      value = original();
    }
    threw = false;
  } finally {
    if (threw) note();
  }
  note();
  return value;
  function note() {
    ${mark}
    var seen = ns.observed || (ns.observed = {}), test = ns.currentTestId || '', gFn = g && (typeof g === 'function' ? g : g.g), rawR = g && g.r;
    function isBuiltinBoolean() {
      return typeof scope.Boolean === 'function' && scope.Boolean.name === 'Boolean' && isNativeFn(scope.Boolean) &&
        scope.Boolean(0) === false && scope.Boolean(1) === true;
    }
    function sameInGuard(${params('origLeaf, altLeaf')}) {
      try {
        var go = gFn(origLeaf), ga = gFn(altLeaf);
        var truthOnly = site[8] === 1 || (site[8] === 2 && isBuiltinBoolean());
        return (truthOnly ? (!go === !ga) : is(go, ga)) ? 1 : 0;
      } catch (e${annotation}) {
        return e && e.__tmtRelAbort ? -1 : e && e.__tmtPropAbort ? -2 : 0;
      }
    }
    for (k = 0; k < edits.length; k++) {
      var f = edits[k][1], same, other, altVal, absorbed = false, sameValueSkip = false, spreadIdx${annotation}, spreadKey, spreadHad;
      if (threw) same = logical ? (f !== 'nullish' || missing) : null;
      else if (kind === 'c') same = null;
      else if (kind === 'p') {
        spreadIdx = Number(f.slice(5));
        spreadKey = site[8][spreadIdx];
        spreadHad = scope.Object.prototype.hasOwnProperty.call(spreadBase, spreadKey);
        same = spreadHad && is(spreadBase[spreadKey], spreadVals[spreadIdx])
          ? (site[9][spreadIdx] ? true : null)
          : false;
      } else if (kind === 'k') {
        var cmeta = site[8];
        if (!clampBuiltins || typeof clampVals[0] !== 'number' || typeof clampVals[1] !== 'number' || typeof clampVals[2] !== 'number') same = null;
        else {
          var oF = cmeta.outer === 'min' ? numMin : numMax, iF = cmeta.inner === 'min' ? numMin : numMax, altV, droppedIdx;
          if (f === 'dropOuter') {
            altV = cmeta.innerPos === 0 ? iF(clampVals[0], clampVals[1]) : iF(clampVals[1], clampVals[2]);
            droppedIdx = cmeta.innerPos === 0 ? 2 : 0;
          } else {
            var keepA = f === 'dropInnerB';
            altV = cmeta.innerPos === 0 ? oF(keepA ? clampVals[0] : clampVals[1], clampVals[2]) : oF(clampVals[0], keepA ? clampVals[1] : clampVals[2]);
            droppedIdx = cmeta.innerPos === 0 ? (keepA ? 1 : 0) : (keepA ? 2 : 1);
          }
          same = is(value, altV) ? (cmeta.pures[droppedIdx] ? true : null) : false;
        }
      } else if (kind === 'u') {
        var curInc = safeProtoMethod(scope.Array.prototype, 'includes');
        if (!curInc || litFn !== curInc || curInc !== arrMethods.includes) same = null;
        else {
          var skipU = Number(f.slice(6));
          var prunedArr = makeArrayWithout(l, skipU);
          same = is(value, scope.Reflect.apply(curInc, prunedArr, [arg1]));
        }
      } else if (kind === 'g') {
        var swappedObj = { ...mergeB, ...mergeA };
        var origKeys = scope.Reflect.ownKeys(value), swapKeys = scope.Reflect.ownKeys(swappedObj);
        var ki, valDiff = false, orderDiff = origKeys.length !== swapKeys.length;
        for (ki = 0; ki < origKeys.length; ki++) {
          var keyName = origKeys[ki];
          if (!is(value[keyName], swappedObj[keyName])) { valDiff = true; break; }
          if (!orderDiff && swapKeys[ki] !== keyName) orderDiff = true;
        }
        same = valDiff ? false : (orderDiff || !mergePure) ? null : true;
      } else if (kind === 'x') {
        var curTest = regexProto ? safeProtoMethod(regexProto, 'test') : null;
        var curExec = regexProto ? safeProtoMethod(regexProto, 'exec') : null;
        if (typeof arg1 !== 'string' || !curTest || regexFn !== curTest || !isNativeFn(curTest) || !isNativeFn(curExec)) same = null;
        else if (value === true && site[8].pattern.indexOf('|') >= 0) same = null;
        else {
          var iso = isolatedRegexTest(site[8].alts[f], site[8].flags, arg1);
          same = iso === null ? null : is(value, iso);
        }
      } else if (kind === 'e') {
        altVal = edited(f);
        same = value === altVal;
        if (same === false && gFn && (op === '===' || op === '!==' || site[9] || (plain(l) && plain(r)))) {
          var gEq = sameInGuard(value, altVal);
          if (gEq === 1) { same = true; absorbed = true; }
          else if (gEq === -1) same = null;
        }
      } else if (!logical) {
        same = alike(f, value);
      } else if (site[5] || f === 'right' || rawR) {
        // A written right side (or switch-free pure guard right side) can be evaluated without touching nested switches.
        // When taken is true, original() already evaluated the right side once and stored its result in value,
        // so never call r() a second time (which would double-count nested mutantCoverage and observed hits).
        if (f === 'right' && !taken) same = true;
        else {
          var okR = 1, rVal = value;
          if (!taken && f !== 'right' && (f === 'left' || (f === 'or' ? !l : missing))) {
            if (rawR) { try { rVal = rawR(); } catch (e${annotation}) { okR = e && (e.__tmtRelAbort || e.__tmtPropAbort) ? -1 : 0; } }
            else if (site[5]) rVal = r();
          } else if (taken && rawR && !site[5] && f === 'nullish' && !missing && !l) {
            okR = -1;
          }
          if (okR === 0) same = false;
          else if (okR === -1) same = null;
          else {
            other = f === 'right' ? constant : f === 'left' ? rVal : (f === 'or' ? !l : missing) ? rVal : l;
            same = site[1] ? !value === !other : is(value, other);
            if (same === false && gFn) {
              var gLog = sameInGuard(value, other);
              if (gLog === 1) { same = true; absorbed = true; }
              else if (gLog === -1) same = null;
            }
          }
        }
      } else {
        same = f === 'left' ? taken : missing || !!l;
        if (same === false && f === 'nullish' && !missing && !l && (site[1] ? !value === !l : is(value, l))) {
          sameValueSkip = true;
        }
      }
      var entry = seen[edits[k][0]] || (seen[edits[k][0]] = { tests: {} }), counts = entry.tests[test] || (entry.tests[test] = [0, 0, 0]);
      if (absorbed) entry.absorbed = true;
      if (logical && f === 'nullish' && same === false) {
        if (sameValueSkip) { if (entry.valueDiffer !== true) entry.sameValueSkip = true; }
        else { entry.valueDiffer = true; entry.sameValueSkip = false; }
      }
      if (kind === 'c' && !threw) {
        if (op === 'copyArray') {
          try { if (scope.Array.isArray(l)) entry.realCopy = true; else entry.nonArray = true; } catch (error) { /* leave unclassified */ }
        } else if (l === null || (typeof l !== 'object' && typeof l !== 'function')) {
          entry.nonPlain = true;
        } else if (!isProxy || !isProxy(l)) {
          try {
            var proto = scope.Object.getPrototypeOf(l);
            if (proto === scope.Object.prototype) entry.realCopy = true; else entry.nonPlain = true;
          } catch (error) { /* leave unclassified */ }
        }
      }
      if (kind === 's' && op === 'idx0') {
        if (threw) entry.threw = true;
        else if (scope.Array.isArray(l) || typeof l === 'string' || (isTypedArray && isTypedArray(l))) entry.sequence = true;
        else if (l != null) {
          var isSeq = false;
          try {
            if (!isProxy || !isTypedArray || isProxy(l)) isSeq = true;
            else {
              for (var cur = l, depth = 0; cur; depth++) {
                if (depth >= 16 || isProxy(cur)) { isSeq = true; break; }
                var atDesc = scope.Object.getOwnPropertyDescriptor(cur, 'at');
                if (atDesc) { isSeq = 'value' in atDesc ? typeof atDesc.value === 'function' : true; break; }
                cur = scope.Object.getPrototypeOf(cur);
              }
            }
          } catch (error) { isSeq = true; }
          if (isSeq) entry.sequence = true; else entry.nonSequence = true;
        }
      }
      // Whether the rule is about what this evaluation had. A session drops an edit whose evaluations are all marked
      // nonSequence before its trials; realCopy and nonPlain say the same where a trial has run already.
      if (op === 'replace' || op === 'replaceAll' || op === 'get' || op === 'in') {
        if (op === 'in' ? mayInherit(l, r) : op === 'get' ? threw || isMap(l) : !isRegExp(arg1)) entry.sequence = entry.realCopy = true;
        else entry.nonSequence = entry.nonPlain = true;
      }
      var slot = same === null ? 'unsure' : same ? 'agree' : 'differ';
      counts[same === null ? 2 : same ? 0 : 1]++;
      if (kind === 'p' && !threw && !entry[slot]) {
        entry[slot] = [spreadHad ? show(spreadBase[spreadKey]) : '(missing)', show(spreadVals[spreadIdx])];
      } else if (kind === 'k' && !threw && !entry[slot]) {
        entry[slot] = clampVals.map(show);
      } else if ((kind === 'u' || kind === 'x') && !threw && !entry[slot]) {
        entry[slot] = [show(arg1)];
      } else if (kind === 'g' && !threw && !entry[slot]) {
        entry[slot] = [show(mergeA), show(mergeB)];
      } else if (kind === 'r' && !entry[slot]) {
        if (op === 'max' || op === 'min') {
          if (!threw) entry[slot] = [show(arg1), show(arg2)];
        } else {
          entry[slot] = threw ? [show(l)] : [show(l), show(arg1)];
        }
      } else if (kind !== 'c' && kind !== 'p' && kind !== 'r' && kind !== 'k' && kind !== 'u' && kind !== 'g' && kind !== 'x' && !entry[slot]) entry[slot] = (logical ? !taken || threw : site[7] === 1) ? [show(l)] : [show(l), show(logical ? value : r)];
      var type = (kind === 'r' && (op === 'max' || op === 'min')) ? typeof arg1 : typeof l;
      if (type === 'number' || type === 'string' || type === 'bigint' || type === 'boolean') entry.typed = true;
    }
  }
}
`;
const outerFirst: Record<string, number> = { return: -1, statement: 0, block: 0, case: 0, catch: 0, expression: 1, observed: 2 };

function unusedName(text: string, base: string): string {
  let name = base;
  while (text.includes(name)) name += '_';
  return name;
}

// A plain edit at the start of a statement must not begin with a token that continues the previous line.
function asStatementStart(mutant: IdentifiedMutant, text: string): string {
  const edited = mutant.mutated.trimStart();
  const risky = (mutant.statement || mutant.leading) && '([`+-/'.includes(edited[0]) && edited[0] !== text[mutant.placement[0]];
  return risky ? ' void 0, ' + edited : mutant.mutated;
}

export function renderBuiltinSwitches(input: Buffer | string, file: string, selected: (line: number) => boolean = () => true, options: BuiltinSwitchOptions = {}): { output: string; mutants: RenderedMutant[]; runtimeComparisonKeys?: string[]; returnSites?: Map<string, ReturnSite> } {
  const text = input.toString();
  const all = collectMutations(text, file, { ...options, selected }) as unknown as MutationRecord[];
  const bytes = byteOffsets(text);
  const found = all.filter(mutation => (!options.keep || options.keep(mutation, text)) &&
    (!options.keepShard || options.keepShard(mutation, file, bytes)));
  const returnSites = new Map<string, ReturnSite>();
  if (!found.length) return { output: text, mutants: [] };
  const shouldAuditIgnore = (mutation: MutationRecord): boolean => Boolean(options.auditIgnores && mutation.ignored !== undefined && mutation.ignoredSourceLine !== undefined);
  const live = found.filter((mutation) => mutation.ignored === undefined || shouldAuditIgnore(mutation));
  const lineStarts = [0];
  for (const match of text.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) lineStarts.push(match.index! + match[0].length);
  const lineOf = (offset: number): number => {
    let line = lineStarts.length - 1;
    while (lineStarts[line] > offset) line--;
    return line;
  };
  const on = unusedName(text, '__tmtOn');
  const cover = unusedName(text, '__tmtCover');
  const shift = unusedName(text, '__tmtShift');
  const cmp = unusedName(text, '__tmtCmp');
  const see = unusedName(text, '__tmtSee');
  const table = unusedName(text, '__tmtSite');
  const valParam = unusedName(text, '__tmtVal');
  const opt = unusedName(text, '__tmtOpt');
  const cond = unusedName(text, '__tmtCond');
  const rel = unusedName(text, '__tmtRel');
  const prop = unusedName(text, '__tmtProp');
  const path = unusedName(text, '__tmtPath');
  const handler = unusedName(text, '__tmtHandler');
  const option = unusedName(text, '__tmtOption');
  const returned = unusedName(text, '__tmtReturned');
  let usedOpt = false;
  let usedCond = false;
  let usedRel = false;
  let usedProp = false;
  let usedPath = false;
  let usedHandler = false;
  let usedOption = false;
  const probed: ProbeRow[] = [];
  const loadedComparisons: string[] = [];
  const identified = (mutation: MutationRecord): IdentifiedMutant => ({ ...mutation,
    id: createHash('sha256').update(JSON.stringify([file, mutation.name, mutation.start, mutation.end, mutation.replacement])).digest('hex').slice(0, 16) });
  const rawMutants: IdentifiedMutant[] = live.map(identified).map((mutant) => mutant.shift === undefined ? mutant
    : { ...mutant, mutated: mutant.mutated.replace(shiftPlaceholder, () => shift) });
  // Share execution between source-equivalent built-in mutations and their targeted probe counterparts in `full`:
  // both keep their original candidate IDs, while the targeted probe handles runtime activation and coverage for both.
  const targetedInFile = rawMutants.filter((mutant) => mutant.targeted !== undefined);
  for (const builtin of rawMutants) {
    if (builtin.targeted !== undefined || builtin.shift !== undefined) continue;
    let matched: IdentifiedMutant | undefined;
    if (builtin.name === 'ArithmeticOperator' && builtin.arithmeticSwap) {
      matched = targetedInFile.find((t) =>
        t.name === 'arithmetic-swap/v1' && t.start === builtin.start && t.end === builtin.end &&
        t.targeted?.form === builtin.arithmeticSwap);
    } else if (builtin.name === 'MethodExpression') {
      matched = targetedInFile.find((t) =>
        ((t.name === 'extreme-swap/v1' && t.operands?.length === 3) || t.name === 'quantifier-swap/v1') &&
        t.start === builtin.start && t.end === builtin.end && t.replacement === builtin.replacement);
    } else if (builtin.name === 'Regex') {
      matched = targetedInFile.find((t) =>
        t.name === 'regex-anchor-slack/v1' &&
        t.targeted?.regexLiteralSpan?.[0] === builtin.start &&
        t.targeted?.regexLiteralSpan?.[1] === builtin.end &&
        t.targeted?.regexLiteralReplacement === builtin.replacement);
    }
    if (matched) {
      builtin.sharedWith = matched.id;
      (matched.sharedIds ??= []).push(builtin.id);
    }
  }
  const switchCandidates = rawMutants.filter((mutant) => !mutant.sharedWith);
  // When built-in expression mutations sit inside an observed probe's syntax but outside its rendered
  // operands (e.g. `arr.length - 1` inside `arr[arr.length - 1]`, `-1` inside `arr.at(-1)`, literals in
  // `['a', 'b'].includes(x)`), lift their switch placement to the enclosing observed expression so no
  // live mutant is dropped when the probe renders only its operands.
  const observedHosts = switchCandidates
    .filter((mutant) => mutant.kind === 'observed')
    .sort((a, b) => (b.placement[1] - b.placement[0]) - (a.placement[1] - a.placement[0]));
  const mutants = observedHosts.length
    ? switchCandidates.map((mutant) => {
      if (mutant.kind !== 'expression') return mutant;
      const [p0, p1] = mutant.placement;
      const host = observedHosts.find((obs) =>
        obs.placement[0] <= p0 && p1 <= obs.placement[1] &&
        (obs.placement[0] !== p0 || obs.placement[1] !== p1) &&
        !(obs.operands ?? []).some(([o0, o1]) => o0 <= p0 && p1 <= o1));
      if (!host) return mutant;
      return {
        ...mutant,
        placement: host.placement,
        statement: host.statement,
        leading: host.leading,
        named: undefined,
        mutated: text.slice(host.placement[0], p0) + mutant.mutated + text.slice(p1, host.placement[1]),
      };
    })
    : rawMutants;

  const groups = new Map<string, SwitchGroup>();
  for (const mutant of mutants) {
    const key = `${mutant.placement[0]}:${mutant.placement[1]}:${mutant.kind}`;
    let group = groups.get(key);
    if (!group) {
      group = { ...mutant, mutants: [] };
      groups.set(key, group);
    }
    group.mutants.push(mutant);
  }
  const returnGroups: ReturnGroup[] = [];
  if (options.returns && mutants.some((mutant) => mutant.targeted)) {
    const siteAt = returnSiteLookup(file, text);
    for (const mutant of mutants) {
      const site = mutant.targeted ? siteAt(...mutant.placement) : null;
      if (site) returnSites.set(mutant.id, site);
    }
    for (const site of new Set(returnSites.values())) {
      for (const place of site.places) returnGroups.push({ kind: 'return', placement: place.kind === 'nothing' ? [place.at, place.at] : place.span, site, place });
    }
  }
  const ordered: Array<SwitchGroup | ReturnGroup> = [...groups.values(), ...returnGroups].sort((a, b) => a.placement[0] - b.placement[0] || b.placement[1] - a.placement[1] ||
    outerFirst[a.kind] - outerFirst[b.kind]);
  let index = 0;

  function render(start: number, end: number): string {
    let out = '';
    let from = start;
    while (index < ordered.length && ordered[index].placement[0] < end) {
      const group = ordered[index++];
      const [first, last] = group.placement;
      out += text.slice(from, first);
      if (group.mutants === undefined) {
        const { site, place } = group as ReturnGroup;
        const key = JSON.stringify(site.key);
        // After a statement the note is one of its own; after `return` it is the returned value.
        if (place.kind === 'nothing') out += place.bare ? ` ${returned}(${key})` : `; ${returned}(${key});`;
        else out += ` ${returned}(${key}, (${render(first, last)})${place.kind === 'throw' ? ', void 0, 1' : site.parameters ? `, () => [${site.parameters.join(', ')}]` : ''})`;
        from = last;
        continue;
      }
      const ids = group.mutants.map((mutant) => JSON.stringify(mutant.id));
      if (group.kind === 'expression') {
        const cmpMutant = group.mutants.find((mutant) => mutant.compareSpan !== undefined);
        let inner: string;
        if (cmpMutant?.compareSpan && cmpMutant.shift !== undefined && first === cmpMutant.compareSpan[0] && last === cmpMutant.compareSpan[3]) {
          const [l0, l1, r0, r1, cmpOp] = cmpMutant.compareSpan;
          const cmpKey = `${file}:${bytes[cmpMutant.shift]}`;
          loadedComparisons.push(cmpKey);
          const leftExpr = render(l0, l1);
          const rightExpr = render(r0, r1);
          while (index < ordered.length && ordered[index].placement[0] < last) index++;
          inner = `${cmp}(${JSON.stringify(cmpKey)}, ${JSON.stringify(cmpOp)}, (${leftExpr}), (${rightExpr}))`;
        } else {
          const allOpts = group.named ? [] : group.mutants.filter((m) => m.name === 'OptionalChaining').sort((a, b) => a.end - b.end);
          const safeOpts: IdentifiedMutant[] = [];
          for (const m of allOpts) {
            if (!m.optReceiverSpan) break;
            if (safeOpts.length > 0) {
              const prev = safeOpts.at(-1)!.optReceiverSpan!;
              const lead = text.slice(m.optReceiverSpan[0], prev[0]);
              if (m.optReceiverSpan[0] > prev[0] || m.optReceiverSpan[1] <= prev[1] || !/^[\s(]*$/.test(lead)) {
                break;
              }
            }
            safeOpts.push(m);
          }
          const lastSafeOpt = safeOpts.at(-1);
          const minOptStart = lastSafeOpt?.optReceiverSpan ? lastSafeOpt.optReceiverSpan[0] : -1;
          const hasSameOrPrefixSwitch = index < ordered.length && (
            (ordered[index].placement[0] === first && ordered[index].placement[1] === last) ||
            ordered[index].placement[0] < minOptStart
          );
          if (lastSafeOpt?.optReceiverSpan && !hasSameOrPrefixSwitch && minOptStart >= first && lastSafeOpt.optReceiverSpan[1] < last) {
            usedOpt = true;
            const prefix = minOptStart > first ? render(first, minOptStart) : '';
            let acc = '';
            for (let k = 0; k < safeOpts.length; k++) {
              const curSpan = safeOpts[k].optReceiverSpan!;
              const isInner = k > 0 && safeOpts[k].continuesChain ? 1 : 0;
              const hasOuter = k < safeOpts.length - 1 && safeOpts[k + 1].continuesChain ? 1 : 0;
              if (k === 0) {
                const seg = render(curSpan[0], curSpan[1]);
                acc = `(${opt}(${JSON.stringify(safeOpts[k].id)}, (${seg}), ${isInner}, ${hasOuter}))`;
              } else {
                const prevSpan = safeOpts[k - 1].optReceiverSpan!;
                const leftParens = text.slice(curSpan[0], prevSpan[0]);
                const seg = render(prevSpan[1], curSpan[1]);
                acc = `(${opt}(${JSON.stringify(safeOpts[k].id)}, ${leftParens}${acc}${seg}, ${isInner}, ${hasOuter}))`;
              }
            }
            const suffix = render(lastSafeOpt.optReceiverSpan[1], last);
            inner = prefix + acc + suffix;
          } else {
            inner = render(first, last);
          }
        }
        if (!group.named) {
          const trueCond = group.mutants.find((m) =>
            m.fullDiagnostic?.kind === 'condition' && m.fullDiagnostic.target === 'true' && m.start === first && m.end === last);
          const falseCond = group.mutants.find((m) =>
            m.fullDiagnostic?.kind === 'condition' && m.fullDiagnostic.target === 'false' && m.start === first && m.end === last);
          if (trueCond || falseCond) {
            usedCond = true;
            const truthMode = (trueCond ?? falseCond)!.fullDiagnostic?.truthMode ?? 0;
            inner = `${cond}(${JSON.stringify(trueCond?.id ?? '')}, ${JSON.stringify(falseCond?.id ?? '')}, ${truthMode}, (${inner}))`;
          }
        }
        const guard = group.mutants.find((mutant) => mutant.targeted?.operator === 'guard');
        if (guard) {
          usedCond = true;
          inner = `${cond}("", ${JSON.stringify(guard.id)}, 1, (${inner}))`;
        }
        const rejection = group.mutants.find((mutant) => mutant.targeted?.operator === 'promiseCatch');
        if (rejection) {
          usedPath = usedHandler = true;
          inner = `${handler}(${JSON.stringify(rejection.id)}, (${inner}))`;
        }
        const dropped = group.mutants.filter((mutant) => mutant.targeted?.operator === 'option' && mutant.start === first && mutant.end === last);
        if (dropped.length) {
          usedOption = true;
          inner = `${option}(${JSON.stringify(dropped.map((mutant) => [mutant.id, mutant.targeted!.key]))}, (${inner}))`;
        }
        // An arrow function bound to a variable keeps the variable's name through an inner binding.
        // A property initializer names the function without adding a binding the function body could see.
        const keepName = (body: string): string => group.named ? `({ ${group.named}: ${body} }).${group.named}` : body;
        const choice = group.mutants.map((mutant) => `${on}(${JSON.stringify(mutant.id)}) ? ${keepName(mutant.mutated)} : `).join('') +
          `(${cover}(${ids.join(', ')}), ${keepName(inner)})`;
        // A statement that starts with `(` could continue the previous line as a call.
        // The leading space separates the switch from a keyword such as `do` or `else`.
        out += group.statement ? ` ${choice}` : group.leading ? ` void 0, (${choice})` : `(${choice})`;
      } else if (group.kind === 'observed') {
        // The operands are rendered in source order; what stands between them is the operation the probe performs.
        // Each in parentheses of its own: a probe inside may begin with `void 0,`, which must stay one argument.
        const operands = (group.operands ?? []).map(([start, end]) => `(${render(start, end)})`);
        const targeted = group.targeted!;
        const { operator, boolean, thunk, spreadKeys, pureProps, clampMeta, setElems, regexMeta, pureMerge, guardSteps, guardTruthMode, nullishSafeLoose, rawRightSpan, rawRightRendered } = targeted;
        // Only the edits beside a written null or undefined say on which side it stands.
        const literalSide = group.mutants.find((mutant) => mutant.targeted?.literalSide !== undefined)?.targeted?.literalSide ?? 0;
        const kind = thunk ? 'l' : ['===', '!==', '==', '!='].includes(operator) ? 'e' : operator.length === 1 ? 'a'
          : (['floor', 'ceil', 'round', 'trunc'].includes(operator) || (['max', 'min'].includes(operator) && operands.length === 2)) ? 'm'
            : operator === 'copyArray' || operator === 'copyObject' ? 'c'
              : operator === 'spreadUpdate' ? 'p'
                : operator === 'clamp' ? 'k'
                  : operator === 'literalIncludes' ? 'u'
                    : operator === 'mergeSpread' ? 'g'
                      : operator === 'regexTest' ? 'x'
                        : ['startsWith', 'endsWith', 'replace', 'replaceAll', 'every', 'some', 'max', 'min', 'get'].includes(operator) ? 'r' : 's';
        const allEdits = group.mutants.flatMap((mutant) => [
          [mutant.id, mutant.targeted!.form],
          ...(mutant.sharedIds ?? []).map((sharedId) => [sharedId, mutant.targeted!.form]),
        ]);
        const allCoverIds = group.mutants.flatMap((mutant) => [mutant.id, ...(mutant.sharedIds ?? [])]);
        const row: ProbeRow = [operator, boolean ? 1 : 0, allEdits, literalSide,
          allCoverIds, targeted.pureRight ? 1 : 0, kind, operands.length];
        if (spreadKeys) row.push(spreadKeys, pureProps);
        else if (clampMeta) row.push(clampMeta);
        else if (regexMeta) row.push(regexMeta);
        else if (pureMerge !== undefined) row.push(pureMerge);
        else if (guardSteps) row.push(guardTruthMode ?? 0, nullishSafeLoose ? 1 : 0);
        probed.push(row);
        let callArgs: string;
        let argCount = operands.length;
        if (thunk) {
          operands[1] = `() => ${operands[1]}`;
          callArgs = operands.join(', ');
          argCount = 2;
        } else if (kind === 'p') {
          callArgs = `${operands[0]}, [${operands.slice(1).map((opExpr) => `() => ${opExpr}`).join(', ')}]`;
          argCount = 2;
        } else if (kind === 'k') {
          callArgs = `[${operands.map((opExpr) => `() => ${opExpr}`).join(', ')}]`;
          argCount = 1;
        } else if (kind === 'u') {
          callArgs = `[${(setElems ?? []).join(', ')}], () => ${operands[0]}`;
          argCount = 2;
        } else if (kind === 'g') {
          callArgs = `() => ${operands[0]}, () => ${operands[1]}`;
          argCount = 2;
        } else if (kind === 'x' && regexMeta) {
          const litEntries = [`orig: () => /${regexMeta.pattern || '(?:)'}/${regexMeta.flags}`];
          for (const [fKey, altPat] of Object.entries(regexMeta.alts)) {
            litEntries.push(`${fKey}: () => /${altPat || '(?:)'}/${regexMeta.flags}`);
          }
          callArgs = `{ ${litEntries.join(', ')} }, () => ${operands[0]}`;
          argCount = 2;
        } else if (kind === 'r') {
          callArgs = `${operands[0]}, ${operands.slice(1).map((opExpr) => `() => ${opExpr}`).join(', ')}`;
          argCount = operands.length;
        } else {
          callArgs = operands.join(', ');
        }
        const rawRhsLiteral = thunk && targeted.pureRight && group.operands?.[1]
          ? text.slice(group.operands[1][0], group.operands[1][1])
          : null;
        const pureRightHasNestedSwitch = rawRhsLiteral !== null && operands[1] !== `() => (${rawRhsLiteral})`;
        const hasRawR = Boolean(thunk && (rawRightSpan || pureRightHasNestedSwitch));
        if ((guardSteps || hasRawR) && argCount <= 3) {
          const pad = ', void 0'.repeat(3 - argCount);
          const bindRel = (srcText: string): string => {
            let outSrc = srcText;
            if (outSrc.includes(relPlaceholder)) {
              usedRel = true;
              outSrc = outSrc.replaceAll(relPlaceholder, rel);
            }
            if (outSrc.includes(propPlaceholder)) {
              usedProp = true;
              outSrc = outSrc.replaceAll(propPlaceholder, prop);
            }
            return outSrc;
          };
          let guardFn: string | null = null;
          if (guardSteps) {
            let guardExpr = `(${valParam})`;
            for (const step of guardSteps) {
              if (step.kind === 'not') {
                guardExpr = `(!${guardExpr})`;
              } else {
                const rhsCode = bindRel(step.rightRendered ?? (step.rightSpan ? text.slice(step.rightSpan[0], step.rightSpan[1]) : ''));
                guardExpr = `(${guardExpr} ${step.op} (${rhsCode}))`;
              }
            }
            const parameter = typed ? `(${valParam}: any)` : valParam;
            guardFn = `${parameter} => ${guardExpr}`;
          }
          const rawRCode = rawRightSpan
            ? bindRel(rawRightRendered ?? text.slice(rawRightSpan[0], rawRightSpan[1]))
            : rawRhsLiteral;
          const guardArg = hasRawR
            ? (guardFn
              ? `{ g: ${guardFn}, r: () => (${rawRCode}) }`
              : `{ r: () => (${rawRCode}) }`)
            : guardFn;
          callArgs = `${callArgs}${pad}, ${guardArg}`;
        }
        const call = `${see}(${probed.length - 1}, ${callArgs})`;
        // Nothing inside the expression is left to render: an index the probe works out itself has no switch.
        while (index < ordered.length && ordered[index].placement[0] < last) index++;
        out += group.statement ? ` ${call}` : group.leading ? ` void 0, (${call})` : `(${call})`;
      } else if (group.kind === 'block') {
        // The semicolon ends a directive prologue that relies on a line break.
        // A function body returns early instead of moving into a block, which would change how its declarations are scoped.
        const bodyStart = group.bodyStart!;
        const bodyEnd = group.bodyEnd!;
        out += group.functionBody
          ? `${text.slice(first, bodyStart)}; if (${on}(${ids[0]})) return; ${cover}(${ids[0]});` +
            `${render(bodyStart, bodyEnd)}${text.slice(bodyEnd, last)}`
          : `${text.slice(first, bodyStart)}; if (${on}(${ids[0]})) {} else { ${cover}(${ids[0]});` +
            `${render(bodyStart, bodyEnd)}\n} ${text.slice(bodyEnd, last)}`;
      } else if (group.kind === 'catch') {
        // The switch and the note of the error stand before the block, which keeps its braces and so its scope. The
        // note at the start is what tells a test that ran the protected code without an error.
        usedPath = true;
        const { clauseStart, parameter, simple, errorName, block, action } = group.catchParts!;
        const before = render(first, clauseStart);
        // A pattern is taken apart after the switch: the edit needs the error itself.
        const head = simple ? render(clauseStart, block[0]) : `catch (${errorName}) `;
        const pattern = parameter && !simple ? `let ${render(parameter[0], parameter[1])} = ${errorName}; ` : '';
        const body = render(block[0], block[1]);
        out += ` { if (!${on}(${ids[0]})) ${cover}(${ids[0]}); ${path}(${ids[0]}, 0); ${before}${head}{ if (${on}(${ids[0]})) { ${action} } else { ` +
          `${path}(${ids[0]}, 1, ${errorName}); ${pattern}${body}\n} }${render(block[1], last)}\n}`;
      } else if (group.kind === 'case') {
        // The case expression can hold switches of its own, so the head is rendered too.
        const bodyStart = group.bodyStart!;
        out += `${render(first, bodyStart)} if (${on}(${ids[0]})) {} else { ${cover}(${ids[0]});${render(bodyStart, last)}\n}`;
      } else {
        out += ' { ' + group.mutants.map((mutant) => `if (${on}(${JSON.stringify(mutant.id)})) { ${mutant.mutated} } else `).join('') +
          `{ ${cover}(${ids.join(', ')}); ${render(first, last)}\n} }`;
      }
      from = last;
    }
    return out + text.slice(from, end);
  }

  // A module that binds its own `globalThis` reaches the real global object through an indirect eval.
  const typed = /\.(?:[cm]?ts|tsx)$/i.test(file);
  // Only annotate generated declarations. Source expressions and serialized probe data stay untouched.
  const syntax: HelperSyntax = {
    params: names => typed ? names.split(', ').map(name => name + '?: any').join(', ') : names,
    dynamic: name => typed ? `(${name} as any)` : name,
    annotation: typed ? ': any' : '',
  };
  const scope = /\bglobalThis\b/.test(text) ? "(0, eval)('this')" : syntax.dynamic('globalThis');
  // A file whose mutations are all ignored keeps its source.
  const rendered = mutants.length ? render(0, text.length) : text;
  const mark = options.trackWorkerSnapshots ? 'if (ns.tmtBeforeObservation) ns.tmtBeforeObservation();' : '';
  const output = mutants.length
    ? rendered + helpers(syntax, on, cover, shift, scope, cmp, loadedComparisons, options.trackLoadedFile ? file : '',
      usedOpt ? opt : '', usedCond ? cond : '', usedRel ? rel : '', usedProp ? prop : '', mark, usedPath ? path : '', usedHandler ? handler : '', usedOption ? option : '', options.foreignMarker) + (returnGroups.length ? returnHelper(returned, scope, syntax) : '') + (probed.length ? probe(syntax, see, table, cover, scope, probed, mark) : '')
    : text;
  // Ignored mutations are reported in source order with the others and get no switch unless auditing tmt:ignore.
  const reported = [...rawMutants, ...found.filter((mutation) => mutation.ignored !== undefined && !shouldAuditIgnore(mutation)).map(identified)]
    .sort((a, b) => a.start - b.start || b.end - a.end);
  return { output, ...(loadedComparisons.length ? { runtimeComparisonKeys: loadedComparisons } : {}), ...(options.returns ? { returnSites } : {}), mutants: reported.map((mutant): RenderedMutant => {
    const reportStart = mutant.reportOffset ?? mutant.start;
    const line = lineOf(reportStart);
    const edit: ByteSpan = [bytes[mutant.start], bytes[mutant.end]];
    return {
      id: mutant.id, mutatorName: mutant.name,
      location: { file, line: line + 1, column: reportStart - lineStarts[line] + 1, start: edit[0], end: edit[1] },
      edit, original: text.slice(mutant.start, mutant.end), replacement: mutant.replacement,
      // The same mutation as a plain source edit, for runners that cannot use switches.
      source: { edit: [bytes[mutant.placement[0]], bytes[mutant.placement[1]]], replacement: asStatementStart(mutant, text) },
      ...(mutant.operator ? { operatorSwap: [bytes[mutant.operator[0]], mutant.operator[1]] } : {}),
      ...(mutant.targeted ? {
        targeted: {
          ...mutant.targeted,
          ...(mutant.targeted.leftSpan ? { leftSpan: [bytes[mutant.targeted.leftSpan[0]], bytes[mutant.targeted.leftSpan[1]]] as ByteSpan } : {}),
          ...(mutant.targeted.rightSpan ? { rightSpan: [bytes[mutant.targeted.rightSpan[0]], bytes[mutant.targeted.rightSpan[1]]] as ByteSpan } : {}),
        },
      } : {}),
      ...(mutant.fullDiagnostic ? { fullDiagnostic: mutant.fullDiagnostic } : {}),
      ...(mutant.sharedWith ? { sharedWith: mutant.sharedWith } : {}),
      ...(mutant.ignored === undefined
        ? {}
        : shouldAuditIgnore(mutant)
          ? { auditIgnoreReason: mutant.ignored }
          : { status: 'ignored', statusReason: mutant.ignored }),
      ...(mutant.ignoredSourceLine === undefined ? {} : { [tmtIgnoreLineSymbol]: mutant.ignoredSourceLine }),
      // A shift switch is driven by the focused analysis and is not a mutation of its own.
      ...(mutant.shift === undefined ? {} : { parametric: { file, at: bytes[mutant.shift] } }),
    };
  }) };
}

// The swaps the focused analysis makes at a comparison boundary: `>=` with `>` and `<=` with `<`.
export const boundarySwap = (mutation: MutationRecord, text: string): boolean => mutation.shift !== undefined || (mutation.operator !== undefined &&
  ['>', '>=', '<', '<='].includes(mutation.operator[1]) && text[mutation.operator[0]] === mutation.operator[1][0]);

// The boundary swaps that a `// Stryker disable` or `// tmt:ignore` comment covers, as `offset:replacement` keys in UTF-8 bytes.
export function ignoredSwaps(input: Buffer | string, file: string, options: BuiltinSwitchOptions = {}): Set<string> {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  if (options.strykerOnly) {
    if (!text.includes('Stryker ')) return new Set();
  } else if (!text.includes('Stryker ') && !/tmt:ignore/i.test(text)) {
    return new Set();
  }
  return new Set(renderBuiltinSwitches(input, file, () => true, {
    ...options,
    skipTmtIgnore: options.strykerOnly === true,
    keep: boundarySwap,
  }).mutants
    .filter((mutant) => mutant.status === 'ignored' && mutant.operatorSwap).map((mutant) => mutant.operatorSwap!.join(':')));
}

// The targeted profile: its own rules, and the comparison boundaries the focused analysis asks about.
export const targetedOrBoundary = (mutation: MutationRecord, text: string): boolean => mutation.targeted !== undefined || boundarySwap(mutation, text);

export function prepareBuiltinSwitches(subjects: SwitchSubject[], options: BuiltinSwitchOptions = {}): { sources: PreparedSource[]; runtimeComparisonKeys: string[]; mutants: RenderedMutant[]; returnSites: Map<string, ReturnSite> } {
  const sources: PreparedSource[] = [];
  const runtimeComparisonKeys = new Set<string>();
  const mutants: RenderedMutant[] = [];
  const returnSites = new Map<string, ReturnSite>();
  const { typeContext, ...restOptions } = options;
  for (const { file, input, selected } of subjects) {
    const typeEquivalence = typeContext?.forFile(file) ?? null;
    const rendered = renderBuiltinSwitches(input, file, selected, { ...restOptions, typeEquivalence });
    if (!rendered.mutants.length) continue;
    if (rendered.output !== input.toString()) sources.push({ file, output: rendered.output });
    mutants.push(...rendered.mutants);
    for (const key of rendered.runtimeComparisonKeys ?? []) runtimeComparisonKeys.add(key);
    for (const [id, site] of rendered.returnSites ?? []) returnSites.set(id, site);
  }
  return { sources, mutants, returnSites, runtimeComparisonKeys: [...runtimeComparisonKeys] };
}
