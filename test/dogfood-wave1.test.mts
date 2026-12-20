import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyBaseline,
  collectReportUnusedTmtIgnores,
  findingId,
  matchTmtIgnore,
  parseBaselineWithReasons,
  serializeBaseline,
  tmtIgnoreDirectives,
} from '../src/baseline.mjs';
import { KNOWN_RULE_NAMES_LOWER, collectMutations } from '../src/builtin-mutations.mjs';
import { renderBuiltinSwitches } from '../src/builtin-switches.mjs';
import { chooseFormat, renderMarkdown, renderText } from '../src/cli-output.mjs';
import { assessIsolatedPlaywrightPass } from '../src/playwright-plan.mjs';
import { assessTrial } from '../src/standard-plan.mjs';
import { targetedGap } from '../src/targeted-gaps.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

test('W1-1 (OB-01): tmt:ignore[ignored-operand@leftCol] only ignores the left operand, not the sibling right operand', () => {
  const line2 = '  if (member.suspendedUntil != null && member.suspendedUntil > today) return false;';
  const leftCol = line2.indexOf('member.suspendedUntil') + 1;
  const rightCol = line2.lastIndexOf('member.suspendedUntil') + 1;
  const code = `// tmt:ignore[ignored-operand@${leftCol}] guard\n${line2}\n`;
  const muts = collectMutations(code, 'src/fees.ts', { targeted: true })
    .filter(m => m.name === 'ignored-operand/v1');
  assert.equal(muts.length, 2);
  const left = muts.find(m => m.targeted?.form === 'left');
  const right = muts.find(m => m.targeted?.form === 'right');
  assert.equal(left.ignored, 'guard', 'left operand at @leftCol must be ignored');
  assert.equal(right.ignored, undefined, `right operand at col ${rightCol} must NOT be ignored by @${leftCol}`);

  const codeRight = `// tmt:ignore[ignored-operand@${rightCol}] right only\n${line2}\n`;
  const mutsRight = collectMutations(codeRight, 'src/fees.ts', { targeted: true })
    .filter(m => m.name === 'ignored-operand/v1');
  assert.equal(mutsRight.find(m => m.targeted?.form === 'left').ignored, undefined);
  assert.equal(mutsRight.find(m => m.targeted?.form === 'right').ignored, 'right only');
});

test('W1-1 (OB-02): single-line chained a && b && c separates outer left-drop column from inner left-drop column', () => {
  const line2 = 'export const ok = (a: boolean, b: boolean, c: boolean) => a && b && c;';
  const colA = line2.indexOf('a &&') + 1;
  const secondAndCol = line2.lastIndexOf('&&') + 1;
  const code = `// tmt:ignore[ignored-operand@${colA}] inner only\n${line2}\n`;
  const leftMuts = collectMutations(code, 'src/chain.ts', { targeted: true })
    .filter(m => m.name === 'ignored-operand/v1' && m.targeted?.form === 'left');
  assert.equal(leftMuts.length, 2);
  const ignored = leftMuts.filter(m => m.ignored);
  const active = leftMuts.filter(m => !m.ignored);
  assert.equal(ignored.length, 1, 'only inner a && b left-drop should be ignored by @colA');
  assert.equal(active.length, 1, 'outer (a && b) && c left-drop should remain active');
  const activeCol = (active[0].reportOffset ?? active[0].start) - code.indexOf('\n') - 1 + 1;
  assert.equal(activeCol, secondAndCol);
});

test('W1-1 (OB-03): tmt:ignore accepts natural diff-facing :mutation selectors (Math.ceil, ||, ??)', () => {
  const code = [
    'export function f(x: number, y: number | null) {',
    '  const a = Math.round(x * 0.5); // tmt:ignore[rounding-swap:Math.ceil] half integers',
    '  const b = Math.min(x, 10); // tmt:ignore[extreme-swap:Math.max] bounded',
    '  const c = y ?? 3; // tmt:ignore[nullish-fallback:||] never falsy',
    '  return a + b + c;',
    '}',
  ].join('\n') + '\n';
  const muts = collectMutations(code, 'src/natural.ts', { targeted: true });
  const roundCeil = muts.find(m => m.name === 'rounding-swap/v1' && m.targeted?.form === 'ceil');
  const roundFloor = muts.find(m => m.name === 'rounding-swap/v1' && m.targeted?.form === 'floor');
  const minMax = muts.find(m => m.name === 'extreme-swap/v1' && m.targeted?.form === 'max');
  const fallbackOr = muts.find(m => m.name === 'nullish-fallback/v1' && m.targeted?.form === 'or');

  assert.equal(roundCeil?.ignored, 'half integers', 'rounding-swap:Math.ceil must match ceil form');
  assert.equal(roundFloor?.ignored, undefined, 'rounding-swap:Math.ceil must not ignore floor');
  assert.equal(minMax?.ignored, 'bounded', 'extreme-swap:Math.max must match max form');
  assert.equal(fallbackOr?.ignored, 'never falsy', 'nullish-fallback:|| must match or form');
});

test('W1-1 (OB-04): unused tmt:ignore warnings list available single-mutant selectors and suggest typos', () => {
  const code = [
    'export function f(x: number) {',
    '  return Math.round(x * 0.5); // tmt:ignore[rounding-swap:nope] wrong selector',
    '}',
  ].join('\n') + '\n';
  const warnings = collectReportUnusedTmtIgnores([['src/f.ts', code]], { mutants: [] }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /available on line 2:/);
  assert.match(warnings[0], /rounding-swap:ceil/);
  assert.match(warnings[0], /rounding-swap:floor/);

  const typoCode = 'export const g = (x: number) => Math.round(x); // tmt:ignore[roundng-swap] typo\n';
  const typoWarnings = collectReportUnusedTmtIgnores([['src/g.ts', typoCode]], { mutants: [] }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(typoWarnings.length, 1);
  assert.match(typoWarnings[0], /Did you mean "rounding-swap"/);
});

test('W1-2 (OB-05): full-mode baseline note() does not inflate hits on nested switches inside short-circuited RHS literals', () => {
  const code = [
    'export function pickIsbn(val) {',
    '  return val || "9780000000002";',
    '}',
    'export function firstTag(tag) {',
    '  return tag ?? "";',
    '}',
  ].join('\n') + '\n';
  const rendered = renderBuiltinSwitches(code, 'src/rhs.js', () => true, { targeted: true });
  const isbnLiteralMutant = rendered.mutants.find(m => m.mutatorName === 'StringLiteral' && m.original === '"9780000000002"');
  const emptyTagMutant = rendered.mutants.find(m => m.mutatorName === 'StringLiteral' && m.original === '""');
  assert.ok(isbnLiteralMutant, 'expected StringLiteral mutant on "9780000000002"');
  assert.ok(emptyTagMutant, 'expected StringLiteral mutant on ""');

  const prevStryker = globalThis.__stryker__;
  const sessionSym = Symbol.for('targeted-mutation-ts/session');
  const prevSession = globalThis[sessionSym];
  globalThis.__stryker__ = { currentTestId: 't1' };
  globalThis[sessionSym] = { phase: 'baseline' };
  try {
    const fn = new Function(`${rendered.output.replace(/export /g, '')}\nreturn { pickIsbn, firstTag };`);
    const { pickIsbn, firstTag } = fn();
    assert.equal(pickIsbn('9781861972712'), '9781861972712');
    // 1 non-nullish + 4 nullish -> "" is reached 4 times, NOT 5!
    assert.equal(firstTag('fiction'), 'fiction');
    assert.equal(firstTag(undefined), '');
    assert.equal(firstTag(null), '');
    assert.equal(firstTag(undefined), '');
    assert.equal(firstTag(null), '');

    const cov = globalThis.__stryker__.mutantCoverage ?? { static: {}, perTest: {} };
    const isbnHits = (cov.perTest?.t1?.[isbnLiteralMutant.id] ?? 0) + (cov.static?.[isbnLiteralMutant.id] ?? 0);
    const emptyTagHits = (cov.perTest?.t1?.[emptyTagMutant.id] ?? 0) + (cov.static?.[emptyTagMutant.id] ?? 0);
    assert.equal(isbnHits, 0, 'short-circuited RHS literal must have 0 hits in baseline');
    assert.equal(emptyTagHits, 4, 'RHS literal reached 4 times must have exactly 4 hits (not 5)');

    // Targeted probe for `val || "9780000000002"` must still know RHS value ("9780000000002") differed from "9781861972712".
    const leftDrop = rendered.mutants.find(m => m.mutatorName === 'ignored-operand/v1' && m.location.line === 2 && m.targeted?.form === 'left');
    assert.ok(leftDrop);
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.t1[1], 1, 'left-drop should still record differ via raw literal');
  } finally {
    globalThis.__stryker__ = prevStryker;
    globalThis[sessionSym] = prevSession;
  }
});

test('W1-2 (OB-06): unstable statusReason distinguishes 0 hits from test-inventory mismatch and workerStops includes file:line', () => {
  const expected = new Map([['t1', { id: 't1', name: 'test 1', file: 'test/a.test.ts', project: '' }]]);
  const zeroHits = (assessTrial as any)(
    { snapshot: { tests: [{ id: 't1', name: 'test 1', file: 'test/a.test.ts', project: '', status: 'passed' }], reason: 'passed', errors: [] }, records: [] },
    expected,
  );
  assert.equal(zeroHits.status, 'unstable');
  assert.match(zeroHits.statusReason, /not reached when re-run|0 hits|did not reach/i);

  const missingTest = (assessTrial as any)(
    { snapshot: { tests: [], reason: 'passed', errors: [] }, records: [{ hits: 2 }] },
    expected,
  );
  assert.equal(missingTest.status, 'unstable');
  assert.match(missingTest.statusReason, /different set of tests|test inventory/i);

  const pwZero = assessIsolatedPlaywrightPass({
    isoPass: { status: 'passed', totalHits: 0, tests: [{ id: 'p1', status: 'passed' }] },
    plan: { hitLimit: 1000 },
    passedTests: new Set(['p1']) as any,
    expectedTestIds: ['p1'],
  });
  assert.equal(pwZero.status, 'unstable');
  assert.match(pwZero.statusReason, /not reached when re-run|did not reach/i);

  const text = renderText({
    runner: 'vitest',
    baseline: { tests: [{ id: 't1' }] },
    mutants: [
      { id: '1e78d9d6c4ac38a2', status: 'unstable', location: { file: 'src/ui/loan-panel.ts', line: 38, column: 41 }, rule: 'StringLiteral', original: '"abc"', replacement: '""' },
    ],
    diagnostics: [],
    trials: {
      isolated: 1,
      fallbackReasons: { 'control-differs': 1 },
      workerStops: [{ detail: 'control-hits-changed', count: 1, file: 'test/loan-panel.test.ts', test: 'checks a book out', expectedHits: 1, actualHits: 0, mutants: ['1e78d9d6c4ac38a2'] }],
    },
  });
  assert.match(text, /src\/ui\/loan-panel\.ts:38/);
});

test('W1-3 (OB-07, OB-08): || -> ?? on (false, false) and unevaluated f===left never fabricate differ/ASSERTION GAP', () => {
  const code = [
    'let sideCalls = 0;',
    'function check(x) { sideCalls++; return x === "yes"; }',
    'export function search(a, b) { return a || check(b); }',
    'export function guardCall(ok, b) { return ok && check(b); }',
    'export function getSideCalls() { return sideCalls; }',
  ].join('\n') + '\n';
  const rendered = renderBuiltinSwitches(code, 'src/logic.js', () => true, { targeted: true });
  const prevStryker = globalThis.__stryker__;
  const sessionSym = Symbol.for('targeted-mutation-ts/session');
  const prevSession = globalThis[sessionSym];
  globalThis.__stryker__ = { currentTestId: 't1' };
  globalThis[sessionSym] = { phase: 'baseline' };
  try {
    const fn = new Function(`${rendered.output.replace(/export /g, '')}\nreturn { search, guardCall, getSideCalls };`);
    const { search, guardCall, getSideCalls } = fn();
    assert.equal(search(false, 'no'), false);
    assert.equal(guardCall(false, 'no'), false);
    assert.equal(getSideCalls(), 1, 'guardCall(false, ...) must not evaluate check() during baseline');

    const orToNullish = rendered.mutants.find(m => m.mutatorName === 'nullish-fallback/v1' && m.targeted?.form === 'nullish');
    assert.ok(orToNullish);
    const orEntry = globalThis.__stryker__.observed[orToNullish.id];
    assert.equal(orEntry.sameValueSkip, true, 'false || check(b)=>false with || -> ?? must mark sameValueSkip');
    assert.notEqual(orEntry.valueDiffer, true, 'false || check(b)=>false must not mark valueDiffer');
    const orGap = targetedGap({ ...orToNullish, status: 'survived' }, {
      agreeing: 0, differing: [{ file: 't.test.ts', name: 't1' }], unsure: [],
      differ: orEntry.differ, sameValueSkip: orEntry.sameValueSkip, valueDiffer: orEntry.valueDiffer,
    });
    assert.equal(orGap.kind, 'INPUT GAP', 'false || false with || -> ?? must classify as INPUT GAP (uncertain), not ASSERTION GAP');
    assert.equal(orGap.uncertain, true);
  } finally {
    globalThis.__stryker__ = prevStryker;
    globalThis[sessionSym] = prevSession;
  }
});

test('W1-3 (OB-09): pure property guard absorbs member.suspendedUntil != null && member.suspendedUntil > today without firing Proxy/getter traps', () => {
  const code = [
    'export function isSuspended(member, today) {',
    '  if (member.suspendedUntil != null && member.suspendedUntil > today) return true;',
    '  return false;',
    '}',
  ].join('\n') + '\n';
  const rendered = renderBuiltinSwitches(code, 'src/fees.js', () => true, { targeted: true });
  const prevStryker = globalThis.__stryker__;
  const sessionSym = Symbol.for('targeted-mutation-ts/session');
  const prevSession = globalThis[sessionSym];
  globalThis.__stryker__ = { currentTestId: 't1' };
  globalThis[sessionSym] = { phase: 'baseline' };
  try {
    const fn = new Function(`${rendered.output.replace(/export /g, '')}\nreturn { isSuspended };`);
    const { isSuspended } = fn();
    // Plain object: null > "2026-11-30" is false, undefined > "2026-11-30" is false
    assert.equal(isSuspended({ suspendedUntil: null }, '2026-11-30'), false);
    assert.equal(isSuspended({}, '2026-11-30'), false);

    const leftDrop = rendered.mutants.find(m => m.mutatorName === 'ignored-operand/v1' && m.targeted?.form === 'left');
    const eqTrue = rendered.mutants.find(m => m.mutatorName === 'equality-constant/v1' && m.targeted?.form === 'true');
    assert.ok(leftDrop && eqTrue);
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.t1[1], 0, 'plain data property guard must absorb left-drop differ');
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.t1[0], 2, 'plain data property guard must record agree for both calls');
    assert.equal(globalThis.__stryker__.observed[eqTrue.id].tests.t1[1], 0, 'plain data property guard must absorb inner != null -> true differ');

    // Proxy and getter must NEVER be triggered an extra time by guard absorption!
    globalThis.__stryker__.currentTestId = 'tProxy';
    let proxyGets = 0;
    let proxyDescs = 0;
    const proxied = new Proxy({ suspendedUntil: null }, {
      get(target, prop) { proxyGets++; return target[prop]; },
      getOwnPropertyDescriptor(target, prop) { proxyDescs++; return Reflect.getOwnPropertyDescriptor(target, prop); },
    });
    assert.equal(isSuspended(proxied, '2026-11-30'), false);
    assert.equal(proxyGets, 1, 'Proxy get trap must run only once (the original left-side read)');
    assert.equal(proxyDescs, 0, 'Proxy getOwnPropertyDescriptor trap must NEVER run');
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.tProxy[1], 0, 'Proxy abort must record unsure, not differ');
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.tProxy[2], 1, 'Proxy abort must record unsure');

    globalThis.__stryker__.currentTestId = 'tGetter';
    let getterCalls = 0;
    const withGetter = {
      get suspendedUntil() { getterCalls++; return null; },
    };
    assert.equal(isSuspended(withGetter, '2026-11-30'), false);
    assert.equal(getterCalls, 1, 'Getter must run only once (the original left-side read)');
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.tGetter[1], 0, 'Getter abort must record unsure, not differ');
    assert.equal(globalThis.__stryker__.observed[leftDrop.id].tests.tGetter[2], 1, 'Getter abort must record unsure');
  } finally {
    globalThis.__stryker__ = prevStryker;
    globalThis[sessionSym] = prevSession;
  }
});

test('W1-3 (PICT): covers all 32 rows of feat+dogfood-wave1.pict.tsv for logical short-circuit probe soundness', () => {
  const pictPath = new URL('../verification/pict/dogfood-wave1.tsv', import.meta.url);
  const rows = readFileSync(pictPath, 'utf8').trim().split(/\r?\n/).slice(1).map(line => {
    const [Operator, Form, LeftValue, RightKind, Context] = line.split('\t');
    return { Operator, Form, LeftValue, RightKind, Context };
  });
  assert.equal(rows.length, 32);

  const opToken = { and: '&&', or: '||', nullish: '??' };
  const formName = { left: 'left', right: 'right', or_to_nullish: 'nullish', nullish_to_or: 'or' };
  const leftValOf = {
    false: false, zero: 0, neg_zero: -0, empty_str: '', null: null, undefined: undefined, truthy: 'ok',
  };

  for (const row of rows) {
    const op = opToken[row.Operator];
    const rhsExpr = row.RightKind === 'pure_literal_switched' ? '"fallback"'
      : row.RightKind === 'pure_data_prop' ? 'obj.v'
        : row.RightKind === 'side_effect_call' ? 'rhsFn()'
          : 'box.v';
    const body = row.Context === 'boolean'
      ? `if (l ${op} ${rhsExpr}) return 1; return 0;`
      : `return l ${op} ${rhsExpr};`;
    const code = `export function run(l, obj, box, rhsFn) { ${body} }\n`;
    const rendered = renderBuiltinSwitches(code, 'src/pict.js', () => true, { targeted: true });

    const prevStryker = globalThis.__stryker__;
    const sessionSym = Symbol.for('targeted-mutation-ts/session');
    const prevSession = globalThis[sessionSym];
    globalThis.__stryker__ = { currentTestId: 't1' };
    globalThis[sessionSym] = { phase: 'baseline' };
    try {
      const fn = new Function(`${rendered.output.replace(/export /g, '')}\nreturn run;`)();
      const l = leftValOf[row.LeftValue];
      const obj = { v: false };
      let rhsCalls = 0;
      const rhsFn = () => { rhsCalls++; return false; };
      let getterCalls = 0;
      const box = { get v() { getterCalls++; return false; } };

      const taken = row.Operator === 'and' ? Boolean(l) : row.Operator === 'or' ? !l : (l === null || l === undefined);
      const rhsVal = row.RightKind === 'pure_literal_switched' ? 'fallback' : false;
      const expectedVal = row.Context === 'boolean'
        ? ((taken ? rhsVal : l) ? 1 : 0)
        : (taken ? rhsVal : l);
      const actual = fn(l, obj, box, rhsFn);
      assert.ok(Object.is(actual, expectedVal), `Row ${JSON.stringify(row)}: return value mismatch`);

      // Invariant 1: RHS side effects / getters never run extra times when short-circuited
      if (row.RightKind === 'side_effect_call') assert.equal(rhsCalls, taken ? 1 : 0, `Row ${JSON.stringify(row)}: rhsFn calls`);
      if (row.RightKind === 'getter_or_proxy') assert.equal(getterCalls, taken ? 1 : 0, `Row ${JSON.stringify(row)}: getter calls`);

      // Invariant 2: nested StringLiteral switch on pure_literal_switched has exact hit count (taken ? 1 : 0)
      if (row.RightKind === 'pure_literal_switched') {
        const strMut = rendered.mutants.find(m => m.mutatorName === 'StringLiteral' && m.original === '"fallback"');
        assert.ok(strMut);
        const cov = globalThis.__stryker__.mutantCoverage ?? { static: {}, perTest: {} };
        const hits = (cov.perTest?.t1?.[strMut.id] ?? 0) + (cov.static?.[strMut.id] ?? 0);
        assert.equal(hits, taken ? 1 : 0, `Row ${JSON.stringify(row)}: nested literal hits`);
      }

      // Invariant 3: target mutant never fabricates differ when value did not actually differ
      const targetForm = formName[row.Form];
      const targetRule = (row.Form === 'or_to_nullish' || row.Form === 'nullish_to_or') ? 'nullish-fallback/v1' : 'ignored-operand/v1';
      const targetMut = rendered.mutants.find(m => m.mutatorName === targetRule && m.targeted?.form === targetForm);
      if (targetMut) {
        const entry = globalThis.__stryker__.observed[targetMut.id];
        const counts = entry?.tests?.t1 ?? [0, 0, 0];
        if (row.Form === 'or_to_nullish' && row.LeftValue === 'false' && row.RightKind === 'side_effect_call') {
          assert.equal(entry.sameValueSkip, true, `Row ${JSON.stringify(row)}: false || rhsFn()=>false must mark sameValueSkip`);
          assert.notEqual(entry.valueDiffer, true, `Row ${JSON.stringify(row)}: false || rhsFn()=>false must not mark valueDiffer`);
        }
        if (row.Form === 'left' && !taken && row.RightKind === 'getter_or_proxy') {
          assert.equal(counts[1], 0, `Row ${JSON.stringify(row)}: Proxy/getter abort on ignored-operand:left must record unsure, not differ`);
        }
      }
    } finally {
      globalThis.__stryker__ = prevStryker;
      globalThis[sessionSym] = prevSession;
    }
  }
});

test('W1-4 (OB-10, OB-11): comparison INPUT GAP renders expression/operands with comparison-scoped findingId, and collapses duplicate witnesses', () => {
  const legacyDiag = {
    kind: 'INPUT GAP',
    site: 'site-1',
    location: { file: 'src/fees.ts', line: 36, column: 12 },
    witness: { operands: [3, 2], original: false, mutant: true, expectation: 'hypothetical-operands' },
    mutations: [{ rule: 'comparison-boundary/v1', original: '<=', replacement: '<', edit: [10, 12] }],
  };
  const enrichedDiag = {
    ...legacyDiag,
    comparison: { expression: 'days <= GRACE_DAYS', left: 'days', right: 'GRACE_DAYS', operator: '<=' },
  };
  assert.notEqual(findingId(enrichedDiag), findingId(legacyDiag), 'comparison expression scopes findingId to prevent collisions across comparisons');

  const dupDiag = {
    kind: 'INPUT GAP',
    site: 'site-2',
    location: { file: 'src/queue.ts', line: 37, column: 30 },
    comparison: { expression: 'this.holds.length < before', left: 'this.holds.length', right: 'before', operator: '<' },
    witness: { operands: [1, 1], original: false, mutant: true, expectation: 'hypothetical-operands' },
    mutations: [{ rule: 'comparison-boundary/v1', original: '<', replacement: '<=', edit: [20, 21] }],
  };
  const dupDiag2 = {
    ...dupDiag,
    mutations: [{ rule: 'comparison-threshold/v1', original: 'before', replacement: '((before) + 1)', edit: [22, 28] }],
  };
  const text = renderText({
    runner: 'vitest',
    baseline: { tests: [{ id: 't1' }] },
    mutants: [
      { id: 'site-1', site: 'site-1', status: 'survived', location: { file: 'src/fees.ts', line: 36, column: 12 }, rule: 'comparison-boundary/v1', original: '<=', replacement: '<' },
      { id: 'site-2', site: 'site-2', status: 'survived', location: { file: 'src/queue.ts', line: 37, column: 30 }, rule: 'comparison-boundary/v1', original: '<', replacement: '<=' },
    ],
    diagnostics: [enrichedDiag, dupDiag, dupDiag2],
  });
  assert.match(text, /days <= GRACE_DAYS/);
  assert.match(text, /days = 3, GRACE_DAYS = 2/);
  const queueOccurrences = text.split('this.holds.length < before').length - 1;
  assert.equal(queueOccurrences, 1, 'duplicate witness at same site must be collapsed to 1 rendered entry');
});

test('W1-4 (OB-12): default renderText hides diagnosed/baseline-suppressed survivors, groups same-location gaps, shows per-file table, and supports --format markdown', () => {
  const rawReport = {
    runner: 'vitest',
    baseline: { tests: [{ id: 't1' }] },
    mutants: [
      { id: 'm1', site: 'm1', status: 'survived', location: { file: 'src/fees.ts', line: 50, column: 7 }, rule: 'ignored-operand/v1', original: 'a && b', replacement: '(a, b)' },
      { id: 'm2', site: 'm2', status: 'survived', location: { file: 'src/fees.ts', line: 50, column: 7 }, rule: 'equality-constant/v1', original: 'a != null', replacement: '(a, null, true)' },
      { id: 'm3', site: 'm3', status: 'survived', location: { file: 'src/catalog.ts', line: 10, column: 5 }, rule: 'nullish-fallback/v1', original: 'x ?? 1', replacement: '(x || 1)' },
      { id: 'm4', site: 'm4', status: 'killed', location: { file: 'src/catalog.ts', line: 12, column: 5 }, rule: 'comparison-boundary/v1', original: '<', replacement: '<=' },
    ],
    diagnostics: [
      { kind: 'INPUT GAP', site: 'm1', location: { file: 'src/fees.ts', line: 50, column: 7 }, rule: 'ignored-operand/v1', expression: 'a && b', missing: 'a test where a is falsy', mutations: [{ rule: 'ignored-operand/v1', edit: [1, 7], replacement: '(a, b)' }] },
      { kind: 'INPUT GAP', site: 'm2', location: { file: 'src/fees.ts', line: 50, column: 7 }, rule: 'equality-constant/v1', expression: 'a != null', missing: 'a test where a is null', mutations: [{ rule: 'equality-constant/v1', edit: [1, 10], replacement: '(a, null, true)' }] },
      { kind: 'INPUT GAP', site: 'm3', location: { file: 'src/catalog.ts', line: 10, column: 5 }, rule: 'nullish-fallback/v1', expression: 'x ?? 1', missing: 'a test where x is 0', mutations: [{ rule: 'nullish-fallback/v1', edit: [10, 16], replacement: '(x || 1)' }] },
    ],
  };
  const base = serializeBaseline([rawReport.diagnostics[2]]);
  const filtered = applyBaseline(rawReport as any, parseBaselineWithReasons(JSON.stringify(base)));

  const text = renderText(filtered);
  // Diagnosed survivors (m1, m2) and baseline-suppressed survivor (m3) must NOT be listed as top `survived` lines in default text!
  assert.doesNotMatch(text, /^src\/fees\.ts:50:7\s+survived/m);
  assert.doesNotMatch(text, /^src\/catalog\.ts:10:5\s+survived/m);
  // Per-file summary table when >= 2 files
  assert.match(text, /src\/fees\.ts/);
  assert.match(text, /src\/catalog\.ts/);

  // Verbose mode shows baseline-suppressed mutant as `suppressed`
  const verboseText = renderText(filtered, { verbose: true });
  assert.match(verboseText, /src\/catalog\.ts:10:5\s+suppressed/);

  // Markdown format
  assert.equal(chooseFormat('markdown', false), 'markdown');
  const md = renderMarkdown(filtered);
  assert.match(md, /^# targeted-mutation/m);
  assert.match(md, /\| File \|/);
  assert.match(md, /src\/fees\.ts:50:7/);
});

test('W1-4 (OB-14, OB-15): baseline preserves informational line/replacement, prior-killed is separated in summary, and CLI suggests flag typos', () => {
  const diag = {
    kind: 'INPUT GAP',
    site: 's1',
    location: { file: 'src/fees.ts', line: 36, column: 12 },
    comparison: { expression: 'days <= GRACE_DAYS', left: 'days', right: 'GRACE_DAYS', operator: '<=' },
    mutations: [{ rule: 'comparison-boundary/v1', original: '<=', replacement: '<', edit: [10, 12] }],
  };
  const serialized = serializeBaseline([diag]);
  assert.equal(serialized.findings[0].line, 36);
  assert.equal(serialized.findings[0].replacement, '<');
  assert.equal(serialized.findings[0].comparison, 'days <= GRACE_DAYS');
  const parsed = parseBaselineWithReasons(JSON.stringify(serialized));
  assert.equal(parsed.entries[0].line, 36);
  assert.equal(parsed.entries[0].replacement, '<');
  assert.equal(parsed.entries[0].comparison, 'days <= GRACE_DAYS');

  const priorText = renderText({
    runner: 'playwright',
    baseline: { tests: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }] },
    mutants: [
      { id: 'k1', status: 'killed', evidence: 'prior-report', location: { file: 'src/a.ts', line: 1, column: 1 }, rule: 'comparison-boundary/v1', original: '<', replacement: '<=' },
      { id: 'k2', status: 'killed', evidence: 'prior-report', location: { file: 'src/a.ts', line: 2, column: 1 }, rule: 'comparison-boundary/v1', original: '<', replacement: '<=' },
      { id: 's1', status: 'unreached', location: { file: 'src/a.ts', line: 3, column: 1 }, rule: 'comparison-boundary/v1', original: '<', replacement: '<=' },
    ],
    diagnostics: [],
  });
  assert.match(priorText, /2 skipped \(prior report\)/);
  assert.doesNotMatch(priorText, /\b2 killed\b/);

  const res = spawnSync(process.execPath, [cli, 'analyze', '--mutator', 'full'], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unknown option "--mutator"\. Did you mean "--mutators"\?/);
});

test('W1-4 (OB-13): UNTESTED CHANGE shows semantic added line and added-only wording instead of unchanged line 1', () => {
  const report = {
    runner: 'vitest',
    baseline: { tests: [{ id: 't1' }] },
    mutants: [
      {
        id: 'u1', site: 'u1', status: 'survived', rule: 'change-undone/v1',
        location: { file: 'src/fees.ts', line: 66, column: 1 },
        original: '    member.activeLoans < loanLimit(member.tier) &&\n    !member.id.startsWith("GUEST-")\n',
        replacement: '    member.activeLoans < loanLimit(member.tier)\n',
        since: '288e0b77aae40000',
        snippet: '!member.id.startsWith("GUEST-")',
      },
      {
        id: 'u2', site: 'u2', status: 'survived', rule: 'change-undone/v1',
        location: { file: 'src/fees.ts', line: 51, column: 34 },
        original: '&& severity !== "lost"',
        replacement: '',
        since: '288e0b77aae40000',
        subhunk: 'logical-term',
        snippet: '&& severity !== "lost"',
        addedOnly: true,
      },
    ],
    diagnostics: [
      {
        kind: 'UNTESTED CHANGE', site: 'u1', location: { file: 'src/fees.ts', line: 66, column: 1 },
        rule: 'change-undone/v1', since: '288e0b77aae40000',
        snippet: '!member.id.startsWith("GUEST-")',
        mutations: [{ rule: 'change-undone/v1', edit: [1, 10], replacement: '' }],
      },
      {
        kind: 'UNTESTED CHANGE', site: 'u2', location: { file: 'src/fees.ts', line: 51, column: 34 },
        rule: 'change-undone/v1', since: '288e0b77aae40000',
        subhunk: 'logical-term',
        snippet: '&& severity !== "lost"',
        addedOnly: true,
        mutations: [{ rule: 'change-undone/v1', edit: [20, 42], replacement: '' }],
      },
    ],
  };
  const text = renderText(report);
  assert.match(text, /!member\.id\.startsWith\("GUEST-"\)/);
  assert.match(text, /without added `&& severity !== "lost"` \(since 288e0b77aae4\)/);
  const verboseText = renderText(report, { verbose: true });
  assert.match(verboseText, /without `&& severity !== "lost"` \(added since 288e0b77aae4\)/);
});

test('Codex 6.2 Sol Round 1 regressions: getter/Proxy on false || o.x, private field #x, legacy baseline compat, markdown incomplete, and multiline unused ignore hints', () => {
  // 1. `false || o.x` where `o.x` is a getter or Proxy returning `false` must NOT record `agree` for `|| -> ??`
  const getterOrCode = [
    'export function pick(o) { return false || o.x; }',
    'export class Box {',
    '  #x = true;',
    '  constructor() { this["#x"] = false; }',
    '  check() { const self = this; return false && self.#x; }',
    '}',
  ].join('\n') + '\n';
  const rendered = renderBuiltinSwitches(getterOrCode, 'src/sol-reg.js', () => true, { targeted: true });
  const prevStryker = globalThis.__stryker__;
  const sessionSym = Symbol.for('targeted-mutation-ts/session');
  const prevSession = globalThis[sessionSym];
  globalThis.__stryker__ = { currentTestId: 'tGetter' };
  globalThis[sessionSym] = { phase: 'baseline' };
  try {
    const { pick, Box } = new Function(`${rendered.output.replace(/export /g, '')}\nreturn { pick, Box };`)();
    let gCalls = 0;
    assert.equal(pick({ get x() { gCalls++; return false; } }), false);
    assert.equal(gCalls, 1, 'getter on false || o.x must run once (original only)');

    globalThis.__stryker__.currentTestId = 'tPlain';
    assert.equal(pick({ x: false }), false);

    const orToNullish = rendered.mutants.find(m => m.mutatorName === 'nullish-fallback/v1' && m.targeted?.form === 'nullish');
    assert.ok(orToNullish);
    assert.deepEqual(globalThis.__stryker__.observed[orToNullish.id].tests.tGetter, [0, 0, 1], 'getter skipped by ?? must record unsure, not agree');
    assert.deepEqual(globalThis.__stryker__.observed[orToNullish.id].tests.tPlain, [0, 0, 1], 'non-literal RHS skipped by ?? records unsure even for self-replacing getters');

    // Self-replacing getter (deletes itself into a data property on first read) must also record unsure!
    globalThis.__stryker__.currentTestId = 'tSelfReplace';
    const lazyObj = {
      get x() {
        Object.defineProperty(this, 'x', { value: false, configurable: true });
        return false;
      },
    };
    assert.equal(pick(lazyObj), false);
    assert.deepEqual(globalThis.__stryker__.observed[orToNullish.id].tests.tSelfReplace, [0, 0, 1], 'self-replacing getter must record unsure');

    // 2. Private field `self.#x` must NOT be speculatively read as public `self["#x"]`
    globalThis.__stryker__.currentTestId = 'tPriv';
    const box = new Box();
    assert.equal(box.check(), false);
    const privLeft = rendered.mutants.find(m => m.mutatorName === 'ignored-operand/v1' && m.location.line === 5 && m.targeted?.form === 'left');
    assert.ok(privLeft);
    assert.equal(globalThis.__stryker__.observed[privLeft.id].tests.tPriv[0], 0, 'private field #x must NOT falsely record agree via public ["#x"]');
  } finally {
    globalThis.__stryker__ = prevStryker;
    globalThis[sessionSym] = prevSession;
  }

  // 3. Legacy ASSERTION GAP baseline ID still suppresses reclassified uncertain INPUT GAP on nullish-fallback/v1
  const oldDiag = {
    kind: 'ASSERTION GAP',
    site: 'nf1',
    location: { file: 'src/catalog.ts', line: 35, column: 92 },
    rule: 'nullish-fallback/v1',
    expression: 'a || b()',
    mutations: [{ rule: 'nullish-fallback/v1', edit: [10, 18], replacement: '(a ?? b())' }],
  };
  const legacyBaseline = parseBaselineWithReasons(JSON.stringify(serializeBaseline([oldDiag])));
  const newReport = {
    mutants: [{ id: 'nf1', site: 'nf1', status: 'survived', location: oldDiag.location, rule: oldDiag.rule, edit: [10, 18], replacement: '(a ?? b())' }],
    diagnostics: [{ ...oldDiag, kind: 'INPUT GAP', uncertain: true }],
  };
  const suppressed = applyBaseline(newReport as any, legacyBaseline);
  assert.equal(suppressed.diagnostics.length, 0, 'legacy ASSERTION GAP baseline ID must still suppress reclassified nullish-fallback INPUT GAP');
  assert.equal(suppressed.suppressed.baseline, 1);

  // 4. renderMarkdown surfaces incomplete evaluation, interruption, and sessionFailure
  const md = renderMarkdown({
    runner: 'vitest',
    evaluation: 'incomplete',
    interrupted: true,
    interruptedSignal: 'SIGTERM',
    unevaluatedCount: 4,
    sessionFailure: { reason: 'Worker crashed' },
    baseline: { tests: [{ id: 't1' }] },
    mutants: [{ id: 'm1', status: 'unevaluated', location: { file: 'src/a.ts', line: 1, column: 1 }, rule: 'comparison-boundary/v1' }],
    diagnostics: [],
  });
  assert.match(md, /evaluation incomplete/);
  assert.match(md, /interrupted by `SIGTERM`/);
  assert.match(md, /Session failure:.*Worker crashed/);

  // 5. Multiline expression unused tmt:ignore still lists candidates on the RHS line
  const multilineCode = [
    'export function ok(a: boolean, b: boolean) {',
    '  return (',
    '    a &&',
    '    b // tmt:ignore[ignored-operand:nope] wrong',
    '  );',
    '}',
  ].join('\n') + '\n';
  const mlWarnings = collectReportUnusedTmtIgnores([['src/ml.ts', multilineCode]], { mutants: [] }, {
    knownRules: KNOWN_RULE_NAMES_LOWER,
  });
  assert.equal(mlWarnings.length, 1);
  assert.match(mlWarnings[0], /available on line 4:/);
  assert.match(mlWarnings[0], /ignored-operand/);
});

test('Codex 6.2 Sol Round 2 regressions: duplicate legacy baseline occurrence, mixed &&/|| column separation, reason preservation, and markdown --list/skipped', () => {
  // 1. Two identical `a || b()` diagnostics: only the first is in legacy baseline -> second reclassified INPUT GAP must NOT be suppressed!
  const d1 = {
    kind: 'ASSERTION GAP',
    site: 'nf-a',
    location: { file: 'src/c.ts', line: 10, column: 5 },
    rule: 'nullish-fallback/v1',
    expression: 'a || b()',
    mutations: [{ rule: 'nullish-fallback/v1', edit: [10, 18], replacement: '(a ?? b())' }],
  };
  const d2 = {
    kind: 'INPUT GAP',
    uncertain: true,
    site: 'nf-b',
    location: { file: 'src/c.ts', line: 20, column: 5 },
    rule: 'nullish-fallback/v1',
    expression: 'a || b()',
    mutations: [{ rule: 'nullish-fallback/v1', edit: [50, 58], replacement: '(a ?? b())' }],
  };
  const legacyOne = serializeBaseline([d1], new Map([[findingId(d1, 0), 'approved first']]));
  const parsed = parseBaselineWithReasons(JSON.stringify(legacyOne));
  const applied = applyBaseline({ mutants: [], diagnostics: [d1, d2] }, parsed);
  assert.equal(applied.suppressed.baseline, 1, 'only the first occurrence must be suppressed');
  assert.equal(applied.diagnostics.length, 1, 'second occurrence must remain unsuppressed');
  assert.equal(applied.diagnostics[0].site, 'nf-b');

  // Rewriting baseline preserves reason from legacy ID for reclassified diagnostic
  const rewritten = serializeBaseline([{ ...d1, kind: 'INPUT GAP', uncertain: true }], parsed.reasons);
  assert.equal(rewritten.findings[0].reason, 'approved first');

  // 2. Mixed `a && b || c` separates inner `&&` left-drop column from outer `||` left-drop column
  const mixedLine = 'export const mix = (a: boolean, b: boolean, c: boolean) => a && b || c;';
  const colA = mixedLine.indexOf('a &&') + 1;
  const colOr = mixedLine.indexOf('||') + 1;
  const mixedCode = `// tmt:ignore[ignored-operand@${colA}:left] inner only\n${mixedLine}\n`;
  const mixedLefts = collectMutations(mixedCode, 'src/mix.ts', { targeted: true })
    .filter(m => m.name === 'ignored-operand/v1' && m.targeted?.form === 'left');
  assert.equal(mixedLefts.length, 2);
  assert.equal(mixedLefts.filter(m => m.ignored).length, 1, 'only inner a && b left-drop must be ignored');
  const activeOuter = mixedLefts.find(m => !m.ignored);
  const outerCol = (activeOuter.reportOffset ?? activeOuter.start) - mixedCode.indexOf('\n') - 1 + 1;
  assert.equal(outerCol, colOr);

  // 3. Markdown renders --list candidates and skipped files
  const md = renderMarkdown({
    runner: 'vitest',
    evaluation: 'listed',
    extraction: [{ file: 'src/bad.ts', path: 'diagnostic', reason: 'parse-error', diagnostics: [{ message: 'Unexpected token' }] }],
    mutants: [{ id: 'm1', status: 'listed', location: { file: 'src/ok.ts', line: 1, column: 5 }, rule: 'comparison-boundary/v1', original: '<', replacement: '<=' }],
    diagnostics: [],
  });
  assert.match(md, /## Skipped files/);
  assert.match(md, /src\/bad\.ts/);
  assert.match(md, /## Listed edits/);
  assert.match(md, /src\/ok\.ts:1:5/);
});
