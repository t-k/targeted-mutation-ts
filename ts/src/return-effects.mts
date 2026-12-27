// What one test saw a function return: each value as text, or null where it cannot be told without running code
// of the program, with the arguments when all are primitive.
export interface ReturnRecord {
  n: number;
  hash: string;
  value?: boolean;
  opaque?: boolean;
  over?: boolean;
  rows?: Array<[text: string | null, args: string[] | null]>;
}

export type ReturnRecords = Record<string, Record<string, ReturnRecord>>;

export interface ReturnComparison {
  test: string;
  trial: ReturnRecord | null | undefined;
  control: ReturnRecord | null | undefined;
}

export type ReturnEffect = { status: 'same' } | {
  status: 'changed';
  test: string;
  original: string;
  edited: string;
  arguments?: string[];
};

// Null where the record is incomplete: a run that is compared with it then proves nothing.
export const returnDigest = (record: ReturnRecord | null | undefined): string | null =>
  !record || record.opaque || record.over ? null : `${record.n}:${record.hash}`;

// Whether a surviving edit changes what the function around it returns. Each test's run with the edit is compared
// with the run without it that follows in the same worker, and only where that one repeats the baseline, so that a
// clock or a random number is no difference. `same` needs every test to agree; anything not known gives null.
export function compareReturns(runs: readonly ReturnComparison[], baseline: (test: string) => string | null): ReturnEffect | null {
  let same = runs.length > 0;
  let returnsValue = false;
  for (const { test, trial, control } of runs) {
    const before = returnDigest(control), after = returnDigest(trial);
    if (before === null || after === null || before !== baseline(test)) { same = false; continue; }
    returnsValue ||= control!.value === true;
    if (before === after) continue;
    same = false;
    // With a call more or less, the values no longer belong to each other.
    if (control!.n !== trial!.n) continue;
    const rows = control!.rows ?? [], edited = trial!.rows ?? [];
    const at = rows.findIndex(([text], index) => text !== null && typeof edited[index]?.[0] === 'string' && edited[index][0] !== text);
    if (at === -1) continue;
    const args = rows[at][1];
    return { status: 'changed', test, original: rows[at][0]!, edited: edited[at][0]!, ...(args ? { arguments: args } : {}) };
  }
  return same && returnsValue ? { status: 'same' } : null;
}

// What a finding says about the function around its edit.
export type ReturnFinding = { status: 'same'; function?: string } | {
  status: 'changed';
  function?: string;
  test: unknown;
  original: string;
  edited: string;
  call?: string;
};

export function returnFinding(effect: Omit<Extract<ReturnEffect, { status: 'changed' }>, 'test'> & { test: unknown } | { status: 'same' },
  site: { name?: string; async: boolean; parameters?: string[] }): ReturnFinding {
  const named = site.name === undefined ? {} : { function: site.name };
  if (effect.status === 'same') return { status: 'same', ...named };
  const args = effect.arguments?.slice();
  while (args?.at(-1) === 'undefined') args.pop();
  return { status: 'changed', ...named, test: effect.test, original: effect.original, edited: effect.edited,
    ...(args && site.parameters ? { call: `${site.async ? 'await ' : ''}${site.name}(${args.join(', ')})` } : {}) };
}

// The helper a rendered file calls with every value a watched function returns or throws. It records only where the
// session asked for it, runs no getter, trap or method of the value, and gives the value back.
export const returnHelper = (name: string, scope: string, { params, annotation }: { params: (names: string) => string; annotation: string }): string => `
function ${name}(${params('key, value, args, thrown')}) {
  var scope = ${scope}, ns = scope.__stryker__;
  if (!ns || !ns.returned || !ns.currentTestId) return value;
  var capture = ns.captureReturns;
  if (capture === 'none' || (capture && typeof capture === 'object' && (capture.ids ? !scope.Object.prototype.hasOwnProperty.call(capture.ids, key) : capture.only !== key))) return value;
  try {
    var byKey = ns.returned[ns.currentTestId] || (ns.returned[ns.currentTestId] = {});
    var entry = byKey[key] || (byKey[key] = { n: 0, hash: '' });
    if (entry.over || ++entry.n > 1000) { entry.over = true; return value; }
    var types = typeof scope.process === 'object' && scope.process && typeof scope.process.getBuiltinModule === 'function' ? scope.process.getBuiltinModule('node:util').types : null;
    var left = 100, unknown = {}, own = scope.Object.getOwnPropertyDescriptor;
    var primitive = function (${params('v')}) {
      if (v === null) return 'null';
      var type = typeof v;
      if (type === 'number') return v === 0 && 1 / v < 0 ? '-0' : '' + v;
      if (type === 'undefined' || type === 'boolean') return '' + v;
      if (type === 'bigint') return v + 'n';
      if (type === 'string' && v.length <= 1000) return scope.JSON.stringify(v);
      throw unknown;
    };
    var describe = function (${params('v, depth')})${annotation} {
      if (v === null || typeof v !== 'object') return primitive(v);
      if (!types || types.isProxy(v) || --left < 0 || depth > 4) throw unknown;
      var proto = scope.Object.getPrototypeOf(v), isList = scope.Array.isArray(v), parts = [], i, d;
      if (types.isDate(v) && proto === scope.Date.prototype) return 'new Date(' + scope.Date.prototype.getTime.call(v) + ')';
      if (proto !== (isList ? scope.Array.prototype : scope.Object.prototype)) throw unknown;
      if (scope.Object.getOwnPropertySymbols(v).length) throw unknown;
      var keys = scope.Object.getOwnPropertyNames(v);
      if (keys.length > 101 || (isList && keys.length !== v.length + 1)) throw unknown;
      for (i = 0; i < keys.length; i++) {
        if (isList && keys[i] === 'length') continue;
        d = own(v, keys[i]);
        if (!d || !('value' in d) || !d.enumerable || keys[i] === '__proto__') throw unknown;
        parts.push((isList ? '' : (/^[A-Za-z_$][\\w$]*$/.test(keys[i]) ? keys[i] : primitive(keys[i])) + ': ') + describe(d.value, depth + 1));
      }
      return isList ? '[' + parts.join(', ') + ']' : parts.length ? '{ ' + parts.join(', ') + ' }' : '{}';
    };
    var text = null, hidden = '', shownArgs = null, i;
    try {
      if (thrown && types && types.isNativeError(value)) {
        // The name alone is reported: a message can hold what the program worked on.
        for (var at = value, step = 0; at && step < 16 && !types.isProxy(at); step++) {
          var named = own(at, 'name');
          if (named) { text = 'throws ' + (typeof named.value === 'string' ? named.value : 'Error'); break; }
          at = scope.Object.getPrototypeOf(at);
        }
        var message = own(value, 'message');
        hidden = message && typeof message.value === 'string' ? message.value : '';
      } else if (thrown) throw unknown;
      else text = describe(value, 0);
      if (text !== null && text.length > 4000) text = null;
    } catch (notDescribed) { text = null; }
    if (text === null) entry.opaque = true;
    else {
      if (text !== 'undefined') entry.value = true;
      var whole = entry.hash + '|' + text + '|' + hidden, a = 5381, b = 52711;
      for (i = 0; i < whole.length; i++) { a = (a * 33 ^ whole.charCodeAt(i)) >>> 0; b = (b * 31 + whole.charCodeAt(i)) >>> 0; }
      entry.hash = a.toString(36) + '-' + b.toString(36);
    }
    if (ns.returnedRows && entry.n <= 32) {
      if (args && !thrown && text !== null) {
        try { shownArgs = args().map(primitive); } catch (notPrimitive) { shownArgs = null; }
      }
      (entry.rows || (entry.rows = [])).push([text, shownArgs]);
    }
  } catch (ignoreReturnErr) {}
  return value;
}
`;
